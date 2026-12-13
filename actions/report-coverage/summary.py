import json
import os
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


def expects_coverage(language):
    if language == "PHP":
        return os.environ.get("PHP_COVERAGE") == "true"

    package = json.loads(Path("package.json").read_text())
    local_ci = package.get("config", {}).get("wooLocalCi") or {}
    declared = local_ci.get("jsCoverage")
    if isinstance(declared, bool):
        return declared
    # Existing Vitest callers opt in through their test command.
    args = iter(package.get("scripts", {}).get("test:js", "").split())
    for arg in args:
        if arg in ("--coverage", "--coverage.enabled"):
            return next(args, None) != "false"
        if arg in ("--coverage=true", "--coverage.enabled=true"):
            return True
    return False


artifact, outcome = sys.argv[1:]
language = "JS" if artifact == "coverage-js" else "PHP"
report = Path("coverage/clover.xml")
required = outcome == "success" and expects_coverage(language)
if not required and not report.is_file():
    sys.exit(0)

try:
    metrics = ET.parse(report).find("project/metrics")
    if metrics is None:
        raise ValueError
    statements = int(metrics.attrib["statements"])
    covered = int(metrics.attrib["coveredstatements"])
    if not 0 <= covered <= statements or (required and statements == 0):
        raise ValueError
except (OSError, ET.ParseError, KeyError, ValueError):
    if not required:
        sys.exit(0)
    message = f"{language} coverage: expected {report} is missing, empty or has invalid metrics."
    print(message)
    sys.exit(f"::error::{message}")

if statements:
    print(f"{language} line coverage: {covered}/{statements} ({100 * covered / statements:.1f}%)")
else:
    print(f"{language} line coverage: no statements")
