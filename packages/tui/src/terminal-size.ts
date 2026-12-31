import { useWindowSize } from "ink";

export interface TerminalSize {
	columns: number;
	rows: number;
}

export function normalizeTerminalSize(size: { columns?: number; rows?: number } | undefined): TerminalSize {
	const columns =
		typeof size?.columns === "number" && Number.isFinite(size.columns) && size.columns >= 1
			? Math.floor(size.columns)
			: 80;
	const rows =
		typeof size?.rows === "number" && Number.isFinite(size.rows) && size.rows >= 1 ? Math.floor(size.rows) : 24;
	return { columns, rows };
}

export function useTerminalSize(): TerminalSize {
	return normalizeTerminalSize(useWindowSize());
}
