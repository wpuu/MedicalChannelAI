from __future__ import annotations

import ast
import unittest
from pathlib import Path

WEB_ROOT = Path(__file__).resolve().parents[2]
CONSUMER_PATH = WEB_ROOT / "api" / "collector-queue.py"
NAMESPACE_PATH = WEB_ROOT / "collector_namespace.py"
EXPECTED_CONSUMER_GROUP = "api/collector-queue.py"
EXPECTED_TOPIC = "medicalchannelai-refresh-v2"


def _string_constants(tree: ast.AST) -> dict[str, str]:
    values: dict[str, str] = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Assign, ast.AnnAssign)):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        value = node.value
        if not isinstance(value, ast.Constant) or not isinstance(value.value, str):
            continue
        for target in targets:
            if isinstance(target, ast.Name):
                values[target.id] = value.value
    return values


def _resolve_string(node: ast.AST | None, constants: dict[str, str]) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return constants.get(node.id)
    return None


class QueueConsumerRegistrationTests(unittest.TestCase):
    def test_private_queue_consumer_group_matches_vercel_function_path(self) -> None:
        source = CONSUMER_PATH.read_text(encoding="utf-8")
        tree = ast.parse(source)
        constants = _string_constants(tree)
        subscribe_calls = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "subscribe"
        ]
        self.assertEqual(len(subscribe_calls), 1)
        keywords = {item.arg: item.value for item in subscribe_calls[0].keywords if item.arg}
        self.assertEqual(
            _resolve_string(keywords.get("consumer_group"), constants),
            EXPECTED_CONSUMER_GROUP,
        )

    def test_subscribe_decorates_only_async_collector_worker(self) -> None:
        tree = ast.parse(CONSUMER_PATH.read_text(encoding="utf-8"))
        registered = []
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for decorator in node.decorator_list:
                    if (isinstance(decorator, ast.Call)
                            and isinstance(decorator.func, ast.Name)
                            and decorator.func.id == "subscribe"):
                        registered.append(node)
        self.assertEqual(len(registered), 1)
        self.assertIsInstance(registered[0], ast.AsyncFunctionDef)
        self.assertEqual(registered[0].name, "collector_worker")

    def test_queue_topic_matches_v2_runtime_namespace(self) -> None:
        consumer_source = CONSUMER_PATH.read_text(encoding="utf-8")
        self.assertIn(f'Topic[dict[str, object]]("{EXPECTED_TOPIC}")', consumer_source)
        namespace_source = NAMESPACE_PATH.read_text(encoding="utf-8")
        namespace_constants = _string_constants(ast.parse(namespace_source))
        self.assertEqual(namespace_constants.get("QUEUE_TOPIC_NAME"), EXPECTED_TOPIC)


if __name__ == "__main__":
    unittest.main()
