/**
 * Theme context. The tokens themselves live in `themes/` — this module is the
 * React binding plus the import path components already use, so a component
 * only ever needs `useTheme()`.
 */
import { createContext, useContext } from "react";
import { DARK_THEME } from "./themes/index.ts";
import type { Theme } from "./themes/tokens.ts";

export const ThemeContext = createContext<Theme>(DARK_THEME);

export function useTheme(): Theme {
	return useContext(ThemeContext);
}

export {
	AUTO_THEME_NAME,
	BUILT_IN_THEME_NAMES,
	BUILT_IN_THEMES,
	CHRISTMAS,
	DARK_THEME,
	DEFAULT_THEME,
	DEUTERANOPIA_DARK,
	deriveTheme,
	HALLOWEEN,
	HIGH_CONTRAST_DARK,
	HIGH_CONTRAST_LIGHT,
	LIGHT_THEME,
	NEW_YEAR_2027,
	resolveBuiltInTheme,
	SPIDERMAN,
	SPLATOON,
	THEME_TOKEN_KEYS,
	type Theme,
	type ThemeBold,
	type ThemeMarks,
	type ThemeOverrides,
	TRITANOPIA_DARK,
	themeForAppearance,
} from "./themes/index.ts";
export { agentTagColor } from "./themes/tokens.ts";
