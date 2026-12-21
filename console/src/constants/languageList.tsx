import type { ReactElement } from "react";
import {
  Languages as SparkChinese02Line,
  Languages as SparkEnglish02Line,
} from "lucide-react";

export interface LanguageConfig {
  key: string;
  label: string;
  icon: ReactElement;
}

export const LANGUAGE_LIST: LanguageConfig[] = [
  { key: "en", label: "English", icon: <SparkEnglish02Line size="1em" /> },
  { key: "zh", label: "简体中文", icon: <SparkChinese02Line size="1em" /> },
];
