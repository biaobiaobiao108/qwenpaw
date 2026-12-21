import { useEffect, useState } from "react";
import api from "../api";

export interface MemoryBackendOption {
  id: string;
  label: string;
  available: boolean;
}

const DEFAULT_BACKENDS: MemoryBackendOption[] = [
  { id: "remelight", label: "ReMe Light", available: true },
  { id: "none", label: "none (disabled)", available: true },
];

export function useMemoryBackends(): MemoryBackendOption[] {
  const [backends, setBackends] = useState(DEFAULT_BACKENDS);
  useEffect(() => {
    let cancelled = false;
    api
      .listMemoryBackends()
      .then((items) => {
        if (cancelled || items.length === 0) return;
        setBackends(
          items.map((item) => ({
            id: item.id,
            label: item.label,
            available: item.available ?? true,
          })),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return backends;
}
