import lightToken from "./bailian-light.json";
import darkToken from "./bailian-dark.json";
import { buildTheme, type BailianToken } from "./buildTheme";

export const bailianTheme = buildTheme(lightToken as BailianToken, false);
export const bailianDarkTheme = buildTheme(darkToken as BailianToken, true);
