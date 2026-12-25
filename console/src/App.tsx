import { createGlobalStyle } from "antd-style";
import {
  App as AntdApp,
  ConfigProvider as AntdConfigProvider,
  message as antdMessage,
  theme as antdTheme,
} from "antd";
import type { ThemeConfig as AntThemeConfig } from "antd";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useLocation,
} from "react-router-dom";
import {
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "./hooks/useUiLocale";
import MainLayout from "./layouts/MainLayout";
import { useTheme } from "./contexts/ThemeContext";
import { FontSizeProvider } from "./contexts/FontSizeContext";
import { ApprovalProvider } from "./contexts/ApprovalContext";
import { ChunkRecoverySuspense } from "./components/ChunkRecoverySuspense";
import { lazyImportWithRetry } from "./utils/lazyWithRetry";
import { getLoginPath, getRouterBasename } from "./utils/navigationMode";

const LoginPage = lazyImportWithRetry("./pages/Login/index");
import { languageApi } from "./api/modules/language";
import { useUploadLimitStore } from "./stores/uploadLimitStore";
import BackendLoadingPage from "./components/BackendLoadingPage";
import {
  resolveAuthGate,
  resolveBackendInfo,
  type BackendInfo,
} from "./auth/gate";
import type { AuthStatusResponse } from "./api/modules/auth";
import { isSafeCssColor } from "./utils/chatThemeColor";
import { bailianDarkTheme, bailianTheme } from "./theme/bailian";
import {
  applyUiFontSizeToRoot,
  getUiFontScale,
  getUiFontSize,
  subscribeUiFontSize,
  UI_FONT_SIZE_DEFAULT,
} from "./utils/uiFontSizePreference";
import type { ThemeConfig } from "./api/modules/theme";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/form-override.css";
import "./styles/spark-global.css";
import "./styles/workspace.css";
import { PressFeedback } from "./components/interaction/PressFeedback";
import { AuthStatusProvider } from "./contexts/AuthStatusContext";
// KaTeX fonts (~120KB woff2 set) load with the markdown chunk via
// RenderableCodeBlock's stylesheet import, not on the entry graph.

export function getAppThemeToken(
  userTheme: ThemeConfig,
  isDark: boolean,
  fontSize: number = UI_FONT_SIZE_DEFAULT,
): NonNullable<AntThemeConfig["token"]> {
  // Grow control heights with the font size so text never outgrows its
  // control box. Clamp the multiplier at 1 so smaller sizes keep the shared
  // semantic control ladder (medium / small / large: 36 / 32 / 44).
  const controlScale = Math.max(1, fontSize / UI_FONT_SIZE_DEFAULT);
  return {
    colorPrimary:
      userTheme.dark?.accent && isDark
        ? userTheme.dark.accent
        : (userTheme.accent ?? (isDark ? "#FF9D4D" : "#FF7F16")),
    borderRadius: 10,
    borderRadiusLG: 16,
    fontFamily:
      "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    fontSize,
    controlHeight: Math.round(36 * controlScale),
    controlHeightSM: Math.round(32 * controlScale),
    controlHeightLG: Math.round(44 * controlScale),
    ...(userTheme.radius
      ? { borderRadius: Number.parseFloat(userTheme.radius) }
      : {}),
  };
}

type AppComponentTokens = NonNullable<AntThemeConfig["components"]>;

/**
 * Spark pins the modal title size outside Ant's font token. Scale it here so
 * portalled modals and confirm dialogs follow the console font size too; at
 * the default size Spark's value passes through unchanged.
 */
export function getAppComponentTokens(
  base: AppComponentTokens = {},
  fontSize: number = UI_FONT_SIZE_DEFAULT,
): AppComponentTokens {
  const titleFontSize = base.Modal?.titleFontSize;
  if (typeof titleFontSize !== "number") return base;
  return {
    ...base,
    Modal: {
      ...base.Modal,
      titleFontSize: titleFontSize * getUiFontScale(fontSize),
    },
  };
}

const GlobalStyle = createGlobalStyle`
* {
  margin: 0;
  box-sizing: border-box;
}
`;

function AuthGuard({
  children,
  authStatus,
  loadingFallback,
}: {
  children: React.ReactNode;
  authStatus: AuthStatusResponse;
  loadingFallback?: React.ReactNode;
}) {
  const location = useLocation();
  const [status, setStatus] = useState<
    "loading" | "auth-required" | "ok" | "error"
  >("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setErrorMessage("");
    resolveAuthGate(authStatus)
      .then((nextStatus) => {
        if (!cancelled) setStatus(nextStatus);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setErrorMessage(
          error instanceof Error ? error.message : "Authentication failed",
        );
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus, retryKey]);

  if (status === "loading") {
    return <>{loadingFallback}</>;
  }
  if (status === "error") {
    return (
      <BackendLoadingPage
        status="error"
        elapsed={0}
        totalSec={1}
        errorMessage={errorMessage}
        onRetry={() => setRetryKey((current) => current + 1)}
      />
    );
  }
  if (status === "auth-required") {
    // Router location updates atomically with the protected route. Reading
    // window.location here can still point at the previous /login URL during
    // a concurrent transition and wrap the redirect a second time.
    const loginTo = getLoginPath(location);
    return <Navigate to={loginTo} replace />;
  }
  return <>{children}</>;
}

function AppInner({
  backendInfo,
  loadingFallback,
}: {
  backendInfo: BackendInfo;
  loadingFallback?: React.ReactNode;
}) {
  const basename = getRouterBasename(window.location.pathname);
  const { i18n } = useTranslation();
  const { isDark, previewTheme: userTheme } = useTheme();
  const uiFontSize = useSyncExternalStore(subscribeUiFontSize, getUiFontSize);
  const effectiveFontSize = uiFontSize;
  // Apply before paint (not in useEffect) so the very first frame already
  // uses the persisted size and there is no visible reflow/flicker.
  useLayoutEffect(() => {
    applyUiFontSizeToRoot(effectiveFontSize);
  }, [effectiveFontSize]);
  const selectedTheme = isDark ? bailianDarkTheme : bailianTheme;
  const lang = i18n.resolvedLanguage || i18n.language || "en";
  const antdLocale = useUiLocale(lang);

  // Static antd APIs (message/modal) render outside this tree; give them
  // the same prefix and theme holderRender did under the design provider.
  useLayoutEffect(() => {
    AntdConfigProvider.config({
      holderRender: (children) => (
        <AntdConfigProvider
          prefixCls="qwenpaw"
          theme={{
            ...selectedTheme,
            algorithm: isDark
              ? antdTheme.darkAlgorithm
              : antdTheme.defaultAlgorithm,
            token: getAppThemeToken(userTheme, isDark, effectiveFontSize),
            components: getAppComponentTokens(
              selectedTheme.components,
              effectiveFontSize,
            ),
          }}
          wave={{ disabled: true }}
        >
          <AntdApp className="spark" message={{ maxCount: 3 }}>
            {children}
          </AntdApp>
        </AntdConfigProvider>
      ),
    });
    antdMessage.config({ top: 24 });
  }, [isDark, userTheme, effectiveFontSize, selectedTheme]);

  useEffect(() => {
    if (!localStorage.getItem("language")) {
      languageApi
        .getLanguage()
        .then(({ language }) => {
          if (language && language !== i18n.language) {
            i18n.changeLanguage(language);
            localStorage.setItem("language", language);
          }
        })
        .catch((err) =>
          console.error("Failed to fetch language preference:", err),
        );
    }
    useUploadLimitStore.getState().fetch();
  }, [i18n]);

  useEffect(() => {
    const darkTheme = isDark ? userTheme.dark : undefined;
    const accent = darkTheme?.accent ?? userTheme.accent;
    const accentHover = userTheme.accent_hover;
    const accentBg = darkTheme?.accent_bg ?? userTheme.accent_bg;
    const root = document.documentElement;
    const setOrRemove = (
      name: string,
      value: string | undefined,
      validateColor = false,
    ) => {
      if (value === undefined) {
        root.style.removeProperty(name);
      } else if (!validateColor || isSafeCssColor(value)) {
        root.style.setProperty(name, value);
      }
    };

    setOrRemove("--app-accent", accent);
    setOrRemove("--app-accent-hover", accentHover);
    setOrRemove("--app-accent-soft", accentBg, true);
    setOrRemove("--app-surface", darkTheme?.surface, true);
    setOrRemove("--app-radius", userTheme.radius);
    setOrRemove("--border-radius", userTheme.radius);
  }, [isDark, userTheme]);

  const routedContent = (
    <BrowserRouter basename={basename}>
      <Routes>
        <Route path="/index.html" element={<Navigate to="/" replace />} />
        <Route
          path="/login"
          element={
            <ChunkRecoverySuspense fallback={null}>
              <LoginPage />
            </ChunkRecoverySuspense>
          }
        />
        <Route
          path="/*"
          element={
            <AuthGuard
              loadingFallback={loadingFallback}
              authStatus={backendInfo.authStatus}
            >
              <MainLayout />
            </AuthGuard>
          }
        />
      </Routes>
    </BrowserRouter>
  );

  return (
    <>
      <GlobalStyle />
      <PressFeedback />
      <AntdConfigProvider
        prefixCls="qwenpaw"
        theme={{
          ...selectedTheme,
          algorithm: isDark
            ? antdTheme.darkAlgorithm
            : antdTheme.defaultAlgorithm,
          token: getAppThemeToken(userTheme, isDark, effectiveFontSize),
          components: getAppComponentTokens(
            selectedTheme.components,
            effectiveFontSize,
          ),
        }}
        wave={{ disabled: true }}
      >
        <AntdConfigProvider locale={antdLocale} prefixCls="qwenpaw">
          <AntdApp message={{ maxCount: 3 }}>
            <ApprovalProvider>
              <FontSizeProvider value={effectiveFontSize}>
                <AuthStatusProvider value={backendInfo.authStatus}>
                  {routedContent}
                </AuthStatusProvider>
              </FontSizeProvider>
            </ApprovalProvider>
          </AntdApp>
        </AntdConfigProvider>
      </AntdConfigProvider>
    </>
  );
}

function App({
  loadingFallback = null,
}: {
  loadingFallback?: React.ReactNode;
}) {
  const [backendInfo, setBackendInfo] = useState<
    "loading" | "error" | BackendInfo
  >("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setBackendInfo("loading");
    setErrorMessage("");
    resolveBackendInfo()
      .then((nextInfo) => {
        if (!cancelled) setBackendInfo(nextInfo);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setErrorMessage(
          error instanceof Error ? error.message : "Backend detection failed",
        );
        setBackendInfo("error");
      });
    return () => {
      cancelled = true;
    };
  }, [retryKey]);

  if (backendInfo === "loading") {
    return <>{loadingFallback}</>;
  }
  if (backendInfo === "error") {
    return (
      <BackendLoadingPage
        status="error"
        elapsed={0}
        totalSec={1}
        errorMessage={errorMessage}
        onRetry={() => setRetryKey((current) => current + 1)}
      />
    );
  }
  return (
    <AppInner backendInfo={backendInfo} loadingFallback={loadingFallback} />
  );
}

export default App;
