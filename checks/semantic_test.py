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
