#!/usr/bin/env python3
"""Recalculate a workbook with LibreOffice headless and report formula results.

Outputs JSON. Exit code 1 and an `error` key mean nothing was recalculated.
`status: "errors_found"` means formulas evaluated to Excel error values; fix them.
Use --out to keep the LibreOffice-recalculated copy as the deliverable (it contains
both formulas and cached values).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ERROR_VALUES = {
    "#NULL!",
    "#DIV/0!",
    "#VALUE!",
    "#REF!",
    "#NAME?",
    "#NUM!",
    "#N/A",
    "#SPILL!",
    "#CALC!",
    "#GETTING_DATA",
}


def require_openpyxl():
    try:
        import openpyxl  # type: ignore

        return openpyxl
    except ImportError:
        raise RuntimeError("openpyxl is required: python -m pip install openpyxl") from None


def find_soffice() -> str | None:
    configured = os.environ.get("SOFFICE_BIN")
    if configured and Path(configured).exists():
        return configured
    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found
    candidates: list[str] = []
    if sys.platform == "win32":
        for root in (os.environ.get("ProgramFiles", r"C:\Program Files"),
                     os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")):
            candidates.append(str(Path(root) / "LibreOffice" / "program" / "soffice.exe"))
    elif sys.platform == "darwin":
        candidates.append("/Applications/LibreOffice.app/Contents/MacOS/soffice")
    else:
        candidates.extend(["/usr/bin/libreoffice", "/usr/bin/soffice", "/snap/bin/libreoffice"])
    for candidate in candidates:
        if Path(candidate).exists():
            return candidate
    return None


def run_recalc(path: Path, timeout: int, workdir: Path) -> Path:
    soffice = find_soffice()
    if soffice is None:
        raise RuntimeError("LibreOffice (soffice) was not found; set SOFFICE_BIN or install LibreOffice")
    source = workdir / "input.xlsx"
    shutil.copyfile(path, source)
    outdir = workdir / "out"
    outdir.mkdir()
    profile = workdir / "profile"
    profile.mkdir()
    command = [
        soffice,
        f"-env:UserInstallation={profile.as_uri()}",
        "--headless",
        "--norestore",
        "--convert-to",
        "xlsx",
        "--outdir",
        str(outdir),
        str(source),
    ]
    completed = subprocess.run(
        command,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    output = outdir / "input.xlsx"
    if not output.is_file():
        detail = (completed.stderr or completed.stdout or "").strip()
        raise RuntimeError(f"LibreOffice did not produce a recalculated workbook: {detail or 'no output'}")
    return output


def summarize(path: Path, recalced: Path | None, out: Path | None, timeout: int) -> dict:
    openpyxl = require_openpyxl()
    formula_wb = openpyxl.load_workbook(path, data_only=False)
    formula_cells = []
    for ws in formula_wb.worksheets:
        for row in ws.iter_rows():
            for cell in row:
                if isinstance(cell.value, str) and cell.value.startswith("="):
                    formula_cells.append((ws.title, cell.coordinate))
    result: dict = {
        "status": "success",
        "total_formulas": len(formula_cells),
        "total_errors": 0,
        "error_summary": {},
        "not_computed": [],
        "locations_truncated": False,
    }
    if not formula_cells:
        if out is not None:
            shutil.copyfile(path, out)
            result["output"] = str(out)
        return result
    if recalced is None or not recalced.is_file():
        raise RuntimeError("no recalculated workbook available")
    value_wb = openpyxl.load_workbook(recalced, data_only=True)
    errors: dict[str, list[str]] = {}
    total_errors = 0
    not_computed: list[str] = []
    truncated = False
    for sheet, coord in formula_cells:
        try:
            cell = value_wb[sheet][coord]
        except KeyError:
            continue
        value = cell.value
        label = f"{sheet}!{coord}"
        if isinstance(value, str) and value.strip() in ERROR_VALUES:
            total_errors += 1
            bucket = errors.setdefault(value.strip(), [])
            if len(bucket) < 100:
                bucket.append(label)
            else:
                truncated = True
        elif value is None:
            if len(not_computed) < 200:
                not_computed.append(label)
            else:
                truncated = True
    result["total_errors"] = total_errors
    result["error_summary"] = errors
    result["not_computed"] = not_computed
    result["locations_truncated"] = truncated
    if total_errors > 0:
        result["status"] = "errors_found"
    if out is not None:
        shutil.copyfile(recalced, out)
        result["output"] = str(out)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Recalculate an xlsx with LibreOffice and report errors")
    parser.add_argument("xlsx")
    parser.add_argument("timeout", nargs="?", type=int, default=30)
    parser.add_argument("--out", help="write the recalculated workbook here")
    args = parser.parse_args(argv)
    payload: dict
    exit_code = 0
    temp_dir = Path(tempfile.mkdtemp(prefix="lbb-recalc-"))
    try:
        source = Path(args.xlsx)
        if not source.is_file():
            raise RuntimeError(f"file not found: {source}")
        # Check for formulas first so a formula-free file never needs LibreOffice.
        openpyxl = require_openpyxl()
        formula_wb = openpyxl.load_workbook(source, data_only=False)
        has_formula = any(
            isinstance(cell.value, str) and cell.value.startswith("=")
            for ws in formula_wb.worksheets
            for row in ws.iter_rows()
            for cell in row
        )
        if not has_formula:
            payload = summarize(source, None, Path(args.out) if args.out else None, args.timeout)
        else:
            recalced = run_recalc(source, args.timeout, temp_dir)
            payload = summarize(source, recalced, Path(args.out) if args.out else None, args.timeout)
    except subprocess.TimeoutExpired:
        payload = {"error": f"LibreOffice timed out after {args.timeout}s"}
        exit_code = 1
    except Exception as error:  # noqa: BLE001 - CLI reports the reason in JSON
        payload = {"error": str(error)}
        exit_code = 1
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
