import { useEffect, useState } from "react";
import { CircleAlert } from "lucide-react";
import { sanitizeSvg } from "../../utils/sanitizeHtml";
import styles from "./index.module.less";

interface MermaidCodeBlockProps {
  chart: string;
}

// Renders Mermaid syntax via Pele (obsidianmd/pele): synchronous,
// dependency-free, themed by CSS variables (--pele-*) so light/dark
// switching needs no re-render. Loaded lazily on first diagram.
export function MermaidCodeBlock({ chart }: MermaidCodeBlockProps) {
  const trimmedChart = chart.trim();
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [isRendering, setIsRendering] = useState<boolean>(!!trimmedChart);

  useEffect(() => {
    if (!trimmedChart) {
      setSvg("");
      setError("");
      setIsRendering(false);
      return;
    }

    let cancelled = false;
    setSvg("");
    setError("");
    setIsRendering(true);

    import("pele")
      .then(({ render }) => {
        if (cancelled) return;
        const { svg: rendered } = render(trimmedChart);
        if (!cancelled) {
          setSvg(rendered);
          setError("");
          setIsRendering(false);
        }
      })
      .catch((renderError) => {
        if (!cancelled) {
          setError(String(renderError));
          setSvg("");
          setIsRendering(false);
        }
      });

    return () => {
      cancelled = true;
    };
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
