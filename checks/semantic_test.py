"""Run from the repository root with python3 -m unittest checks.semantic_test."""
import unittest
from unittest.mock import patch

from agent import semantic


class TokenWindows(unittest.TestCase):
    def test_coverage_and_overlap(self):
        for length in (510, 511, 834, 956, 957, 4000):
            tokens = list(range(length)) + [-1]
            with patch.object(semantic, "model_request", return_value={"tokens": tokens}):
                parts = semantic.windows("socket", "a" * 1000)
            if length == 510:
                self.assertEqual(parts, ["a" * 1000])
                continue
            self.assertEqual(parts[0], tokens[:510] + [-1])
            restored = parts[0][:-1]
            for part in parts[1:]:
                self.assertLessEqual(len(part), 511)
                self.assertEqual(part[-1], -1)
                self.assertEqual(part[:64], restored[-64:])
                restored.extend(part[64:-1])
            self.assertEqual(restored, tokens[:-1])

    def test_upgrade_reuses_only_the_first_window(self):
        doc = dict(key="i:1:1", body="л" * 500, digest="w2:example", reuse=True)
        with patch.object(semantic, "model_request", return_value={"tokens": list(range(835))}), \
             patch.object(semantic, "embed", return_value=[0.5]) as embed:
            self.assertEqual(semantic.index_item("socket", doc)["windows"], [None, [0.5]])
            embed.assert_called_once_with("socket", list(range(446, 835)))

    def test_query_repeats_instruction_and_combines_every_window(self):
        text = "л" * 450
        tokens = list(range(1010))
        def tokenize(_, route, payload):
            self.assertEqual(route, "/tokenize")
            if payload["content"] == semantic.QUERY_PREFIX:
                return {"tokens": [-3, -2]}
            return {"tokens": tokens + ([-1] if payload["add_special"] else [])}

        with patch.object(semantic, "model_request", side_effect=tokenize), \
             patch.object(semantic, "embed", side_effect=[[1, 0], [0, 1], [0, 1]]) as embed:
            result, = semantic.encode("socket", [text], query=True)
            parts = [call.args[1] for call in embed.call_args_list]
            self.assertEqual(len(parts), 3)
            for part in parts:
                self.assertEqual(part[:2], [-3, -2])
                self.assertEqual(part[-1], -1)
                self.assertLessEqual(len(part), 511)
            self.assertEqual(parts[-1][-2], tokens[-1])
            self.assertAlmostEqual(result[0], 1 / 5**0.5)
            self.assertAlmostEqual(result[1], 2 / 5**0.5)

    def test_short_query_is_unchanged(self):
        with patch.object(semantic, "model_request") as tokenize, \
             patch.object(semantic, "embed", return_value=[0.6, 0.8]) as embed:
            self.assertEqual(semantic.encode("socket", ["resize"], query=True), [[0.6, 0.8]])
            embed.assert_called_once_with("socket", semantic.QUERY_PREFIX + "resize")
            tokenize.assert_not_called()
