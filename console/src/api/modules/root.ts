import { request } from "../request";

export const rootApi = {
  readRoot: () => request<unknown>("/"),
  getVersion: (signal?: AbortSignal) =>
    request<{ version: string }>("/version", { signal }),
};
