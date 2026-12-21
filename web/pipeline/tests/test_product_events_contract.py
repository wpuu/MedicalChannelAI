from __future__ import annotations

import json
import unittest
from pathlib import Path


WEB_ROOT = Path(__file__).resolve().parents[2]
PRIVATE_CORE = WEB_ROOT / "api" / "_privateCore.js"
PRIVATE_DB = WEB_ROOT / "api" / "_privateDb.js"
VERCEL_CONFIG = WEB_ROOT / "vercel.json"
CLIENT = WEB_ROOT / "src" / "services" / "productEvents.ts"

# The single allowlist shared by DB CHECK, server validation and the client.
# Keeping the three in lockstep is the point of this contract: a new event
# name must be added in all three places (and here) in the same change.
EVENT_NAMES = [
    "today_viewed",
    "opportunity_viewed",
    "followup_updated",
    "feedback_submitted",
    "client_error",
]


class ProductEventsContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.core = PRIVATE_CORE.read_text(encoding="utf-8")
        cls.db = PRIVATE_DB.read_text(encoding="utf-8")
        cls.client = CLIENT.read_text(encoding="utf-8")
        cls.vercel = json.loads(VERCEL_CONFIG.read_text(encoding="utf-8"))

    def test_route_dispatch_and_validation_exist(self) -> None:
        self.assertIn("if (route === 'product-event') return productEventRoute(request, response, user)", self.core)
        self.assertIn("async function productEventRoute(request, response, user)", self.core)
        self.assertIn("if (!allow(request, response, ['POST'])) return", self.core)
        self.assertIn("await ensurePrivateSchema()", self.core)
        for name in EVENT_NAMES:
            self.assertIn(f"'{name}'", self.core, f"server allowlist missing {name}")

    def test_schema_table_and_version_bump(self) -> None:
        self.assertIn("CREATE TABLE IF NOT EXISTS private_product_events", self.db)
        self.assertIn("private_product_events_user_created_idx", self.db)
        # ensurePrivateSchema short-circuits at the recorded version, so the
        # new table only materializes in existing deployments if the schema
        # version moved. Guard the exact bumped value against accidental revert.
        self.assertIn("const PRIVATE_SCHEMA_VERSION = '2026-09-29-product-events-v2-client-errors'", self.db)
        # v1 deployments already hold the table with the narrower CHECK, so
        # the v2 migration must widen it in place.
        self.assertIn("DROP CONSTRAINT IF EXISTS private_product_events_event_name_check", self.db)
        self.assertIn("'client_error'", self.db)

    def test_events_rewrite_points_at_product_event_route(self) -> None:
        rewrites = {
            item.get("source"): item.get("destination")
            for item in self.vercel.get("rewrites", [])
            if isinstance(item, dict)
        }
        self.assertEqual(rewrites.get("/api/events"), "/api/private?route=product-event")

    def test_client_allowlist_matches_server(self) -> None:
        for name in EVENT_NAMES:
            self.assertIn(f"'{name}'", self.client, f"client allowlist missing {name}")
        self.assertIn("`/events`", self.client.replace('`${apiBaseUrl}/events`', "`/events`"))


if __name__ == "__main__":
    unittest.main()
