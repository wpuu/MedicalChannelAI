from __future__ import annotations

import os
import shutil
import subprocess
import unittest
from pathlib import Path


WEB_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = WEB_ROOT / "scripts" / "operations-summary.mjs"


class OperationsSummaryContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.script = SCRIPT.read_text(encoding="utf-8")

    def test_script_aggregates_without_selecting_per_user_rows(self) -> None:
        lowered = self.script.lower()
        # Aggregate-only access: distinct-user counts, never per-user/per-card rows.
        self.assertIn("count(distinct user_id)", lowered)
        self.assertIn("client_error", lowered)
        self.assertNotIn("opportunity_id", self.script)
        self.assertNotIn("group by user_id", lowered)

    def test_script_fails_loudly_without_database_url(self) -> None:
        node = shutil.which("node")
        if node is None:
            self.skipTest("node not available")
        env = {k: v for k, v in os.environ.items() if k not in {"DATABASE_URL", "POSTGRES_URL"}}
        result = subprocess.run(
            [node, str(SCRIPT)],
            cwd=WEB_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("DATABASE_URL_OR_POSTGRES_URL_REQUIRED", result.stderr)


if __name__ == "__main__":
    unittest.main()
