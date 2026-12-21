from __future__ import annotations

import json
import re
import unittest
from pathlib import Path


WEB_ROOT = Path(__file__).resolve().parents[2]
VERCEL_CONFIG = WEB_ROOT / "vercel.json"
ENV_PRODUCTION = WEB_ROOT / ".env.production"

# web/.env.production is tracked on purpose (see .gitignore note): it carries
# public VITE_* build selectors for the static verified trial. This contract
# keeps it that way forever -- any future secret smuggled into the file turns
# CI red instead of leaking through git history.
ALLOWED_ENV_KEYS = {"VITE_BUILD_MODE", "VITE_DEMO_DATASET", "VITE_API_BASE_URL"}
SECRET_KEY_RE = re.compile(r"secret|token|password|passwd|database|postgres|api_?key|private", re.IGNORECASE)


def _global_headers() -> dict[str, str]:
    config = json.loads(VERCEL_CONFIG.read_text(encoding="utf-8"))
    for item in config.get("headers", []):
        if item.get("source") == "/(.*)":
            return {str(h["key"]).lower(): str(h["value"]) for h in item.get("headers", [])}
    raise AssertionError("no /(.*) header rule in vercel.json")


def _csp_directives(value: str) -> dict[str, str]:
    directives: dict[str, str] = {}
    for part in value.split(";"):
        tokens = part.strip().split()
        if tokens:
            directives[tokens[0]] = " ".join(tokens[1:])
    return directives


class SecurityHeadersContractTests(unittest.TestCase):
    def test_global_headers_include_csp_frame_and_hsts(self) -> None:
        headers = _global_headers()
        self.assertEqual(headers.get("x-frame-options"), "SAMEORIGIN")
        self.assertIn("max-age=", headers.get("strict-transport-security", ""))

        csp = _csp_directives(headers.get("content-security-policy", ""))
        self.assertEqual(csp.get("default-src"), "'self'")
        self.assertEqual(csp.get("frame-ancestors"), "'self'")
        # Inline scripts/eval are never needed by the Vite build output; keep
        # script-src strict so a future inline-script regression is visible.
        self.assertEqual(csp.get("script-src"), "'self'")
        self.assertNotIn("unsafe-eval", headers.get("content-security-policy", ""))
        self.assertEqual(csp.get("object-src"), "'none'")

    def test_tracked_env_production_contains_public_build_vars_only(self) -> None:
        text = ENV_PRODUCTION.read_text(encoding="utf-8")
        keys: dict[str, str] = {}
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            key, _, value = line.partition("=")
            keys[key.strip()] = value.strip()

        self.assertLessEqual(set(keys), ALLOWED_ENV_KEYS, f"unexpected keys: {sorted(set(keys) - ALLOWED_ENV_KEYS)}")
        for key in keys:
            self.assertIsNone(SECRET_KEY_RE.search(key), f"secret-looking key tracked in .env.production: {key}")
        self.assertIn(keys.get("VITE_BUILD_MODE", ""), {"demo", "pilot"})
        self.assertIn(keys.get("VITE_DEMO_DATASET", ""), {"verified", "synthetic"})
        # Relative same-origin API base only; never an absolute collector URL.
        self.assertIn(keys.get("VITE_API_BASE_URL", ""), {"", "/api"})


if __name__ == "__main__":
    unittest.main()
