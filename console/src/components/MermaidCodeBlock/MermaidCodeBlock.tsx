import { useEffect, useState } from "react";
import type { RefObject } from "react";
import { CircleAlert } from "lucide-react";
import { sanitizeSvg } from "../../utils/sanitizeHtml";
import styles from "./index.module.less";
import { readDiagramTheme, type RenderedDiagram } from "./exportDiagram";

interface MermaidCodeBlockProps {
  chart: string;
  // Reports the latest rendered diagram (or null while pending/failed) so
  // the owning block can offer image export of exactly what is shown.
  onRendered?: (diagram: RenderedDiagram | null) => void;
  // The themed container element; exporters read live CSS variables here.
  containerRef?: RefObject<HTMLDivElement | null>;
}

// Renders Mermaid syntax via Pele (obsidianmd/pele): synchronous,
// dependency-free, themed by CSS variables (--pele-*) so light/dark
// switching needs no re-render. Loaded lazily on first diagram.
export function MermaidCodeBlock({
  chart,
  onRendered,
  containerRef,
}: MermaidCodeBlockProps) {
  const trimmedChart = chart.trim();
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [isRendering, setIsRendering] = useState<boolean>(!!trimmedChart);

  useEffect(() => {
    if (!trimmedChart) {
      setSvg("");
      setError("");
      setIsRendering(false);
      onRendered?.(null);
      return;
    }

    let cancelled = false;
    setSvg("");
    setError("");
    setIsRendering(true);
    onRendered?.(null);

    import("pele")
      .then(({ render }) => {
        if (cancelled) return;
        const { svg: rendered, width, height } = render(trimmedChart);
        const clean = sanitizeSvg(rendered);
        if (!cancelled) {
          setSvg(rendered);
          setError("");
          setIsRendering(false);
          onRendered?.({
            svg: clean,
            width,
            height,
            theme: readDiagramTheme(containerRef?.current ?? null),
          });
        }
      })
      .catch((renderError) => {
        if (!cancelled) {
          setError(String(renderError));
          setSvg("");
          setIsRendering(false);
          onRendered?.(null);
        }
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedChart]);

  if (error) {
    return (
      <div className={styles.mermaidError} role="alert">
        <CircleAlert aria-hidden="true" size={18} />
        <div>
          <strong>Unable to render diagram</strong>
          <span>{error}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`${styles.mermaidDiagram}${
        isRendering ? ` ${styles.isLoading}` : ""
      }`}
    >
      {isRendering ? (
        <div className={styles.placeholder} aria-hidden="true">
          Loading diagram…
        </div>
      ) : null}
      {svg ? (
        <div
          className={styles.content}
          dangerouslySetInnerHTML={{ __html: sanitizeSvg(svg) }}
        />
      ) : null}
    </div>
  );
}
