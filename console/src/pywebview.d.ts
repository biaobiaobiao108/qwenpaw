interface PyWebViewAPI {
  open_external_link?: (url: string) => void;
  open_workspace_html?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<boolean>;
  save_file?: (
    url: string,
    filename: string,
    headers?: Record<string, string>,
  ) => Promise<boolean>;
}

interface Window {
  pywebview?: {
    api: PyWebViewAPI;
  };
}
