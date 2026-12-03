"""Export directional walking grades aligned to the current simulator road network."""

import argparse
import json
import math
from pathlib import Path

from openpyxl import load_workbook


def network_signature(nodes, edges):
    """Fingerprint the ordered geometry and lengths shared with routing.js."""
    value = 2166136261
    for lat, lon in nodes:
        for number in (round(lat * 10_000_000), round(lon * 10_000_000)):
            value = ((value ^ number) * 16777619) & 0xFFFFFFFF
    for start, end, length, *_ in edges:
        for number in (start, end, round(length * 100)):
            value = ((value ^ number) * 16777619) & 0xFFFFFFFF
    return value


def read_grades(source, nodes, edges):
    workbook = load_workbook(source, read_only=True, data_only=True)
    grades = []
    try:
        rows = workbook["도보 구간"].iter_rows(max_col=10, values_only=True)
        headers = next(rows)
        geometry_headers = ("구간번호", "시작 위도", "시작 경도", "끝 위도", "끝 경도", "길이(m)")
        if headers[:6] != geometry_headers or headers[9] != "경사(%) 시작→끝":
            raise ValueError("Unexpected walking grade columns.")
        for index, row in enumerate(rows):
            if index >= len(edges) or row[0] != index:
                raise ValueError(f"Unexpected walking edge index at data row {index + 1}.")
            start, end, length, *_ = edges[index]
            if list(row[1:3]) != nodes[start] or list(row[3:5]) != nodes[end] or row[5] != length:
                raise ValueError(f"Walking edge {index} does not match the map coordinates, direction or length.")
            grade = row[9]
            if not isinstance(grade, (float, int)) or not math.isfinite(grade):
                raise ValueError(f"Walking edge {index} has no numeric grade.")
            # Store signed tenths of a percent. The workbook limits Tobler's input to ±30%.
            grades.append(round(max(-30, min(30, grade)) * 10))
    finally:
        workbook.close()
    if len(grades) != len(edges):
        raise ValueError(f"The worksheet covers {len(grades)} of the {len(edges)} walking edges.")
    return grades


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--dist", type=Path, default=Path(__file__).resolve().parent / "dist")
    args = parser.parse_args()
    source = (args.dist / "map-data.js").read_text(encoding="utf-8")
    data = json.loads(source.split(" = ", 1)[1].strip().removesuffix(";"))
    grades = read_grades(args.workbook, data["nodes"], data["edges"])
    payload = {"signature": network_signature(data["nodes"], data["edges"]), "grades": grades}
    text = json.dumps(payload, separators=(",", ":"), allow_nan=False)
    (args.dist / "walk-grade-data.js").write_text(f"window.GWANAK_WALK_GRADES = {text};\n", encoding="utf-8")
    print(f"Exported {len(grades):,} walking grades.")


if __name__ == "__main__":
    main()
