import unittest
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app import config, receipt_category
from app.receipt_category import classify_category


class CategoryClassifierTests(unittest.TestCase):
    def test_uses_jev_choice_when_confident(self):
        with (
            patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True),
            patch.object(config, "TYPESAFE_API_KEY", "key"),
            patch.object(config, "TYPESAFE_CATEGORY_MIN_CONFIDENCE", 0.6),
            patch.object(receipt_category, "_jev_classify", return_value=("Food", 0.96)),
        ):
            self.assertEqual(
                classify_category("Starbucks", [{"description": "Vt Pep Mocha"}]),
                ("Food", 0.96, "jev"),
            )

    def test_low_confidence_jev_falls_back_to_embeddings(self):
        with (
            patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True),
            patch.object(config, "TYPESAFE_API_KEY", "key"),
            patch.object(config, "TYPESAFE_CATEGORY_MIN_CONFIDENCE", 0.6),
            patch.object(config, "RECEIPT_CATEGORY_EMBED_FALLBACK", True),
            patch.object(receipt_category, "_jev_classify", return_value=("Food", 0.30)),
            patch.object(receipt_category, "_embedding_classify", return_value=("Transport", 0.51)),
        ):
            self.assertEqual(
                classify_category("Grab", [{"description": "Ride"}]),
                ("Transport", 0.51, "bge-m3"),
            )

    def test_jev_error_falls_back_to_embeddings(self):
        with (
            patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True),
            patch.object(config, "TYPESAFE_API_KEY", "key"),
            patch.object(config, "RECEIPT_CATEGORY_EMBED_FALLBACK", True),
            patch.object(receipt_category, "_jev_classify", side_effect=TimeoutError("slow")),
            patch.object(receipt_category, "_embedding_classify", return_value=("Food", 0.44)),
        ):
            self.assertEqual(
                classify_category("Kopitiam", [{"description": "Kopi"}]),
                ("Food", 0.44, "bge-m3"),
            )

    def test_unavailable_when_disabled_and_no_fallback(self):
        with (
            patch.object(config, "TYPESAFE_CATEGORY_ENABLED", False),
            patch.object(config, "RECEIPT_CATEGORY_EMBED_FALLBACK", False),
        ):
            self.assertEqual(classify_category("Anywhere", []), ("", 0.0, "unavailable"))

    def test_never_raises_when_every_path_fails(self):
        with (
            patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True),
            patch.object(config, "TYPESAFE_API_KEY", "key"),
            patch.object(config, "RECEIPT_CATEGORY_EMBED_FALLBACK", True),
            patch.object(receipt_category, "_jev_classify", side_effect=RuntimeError("boom")),
            patch.object(receipt_category, "_embedding_classify", side_effect=RuntimeError("no model")),
        ):
            self.assertEqual(classify_category("X", [{"description": "Y"}]), ("", 0.0, "unavailable"))

    def test_jev_classify_builds_choice_state_and_reads_answer(self):
        captured: dict = {}

        class FakeClient:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def system_one(self, **kwargs):
                captured.update(kwargs)
                return SimpleNamespace(
                    choices={"category": SimpleNamespace(choice="Food", confidence=0.9)}
                )

        def fake_choice(**kwargs):
            captured["choice_kwargs"] = kwargs
            return kwargs

        fake_sdk = SimpleNamespace(TypeSafeClient=FakeClient, Choice=fake_choice, RetryPolicy=dict)
        with patch.dict("sys.modules", {"typesafe_sdk": fake_sdk}):
            choice, confidence = receipt_category._jev_classify(
                "Starbucks", [{"description": "Vt Pep Mocha"}]
            )

        self.assertEqual((choice, confidence), ("Food", 0.9))
        self.assertEqual(captured["state"]["merchant"], "Starbucks")
        self.assertEqual(captured["state"]["items"], [{"description": "Vt Pep Mocha"}])
        self.assertIn("category", captured["questions"])
        self.assertIn("Food", captured["choice_kwargs"]["criteria"])

    def test_jev_confidence_derived_from_probabilities_when_absent(self):
        class Answer:
            choice = "Transport"
            probabilities = {"Transport": 0.7, "Food": 0.3}

        class FakeClient:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def system_one(self, **_kwargs):
                return SimpleNamespace(choices={"category": Answer()})

        fake_sdk = SimpleNamespace(TypeSafeClient=FakeClient, Choice=lambda **k: k, RetryPolicy=dict)
        with patch.dict("sys.modules", {"typesafe_sdk": fake_sdk}):
            choice, confidence = receipt_category._jev_classify("Petronas", [])

        self.assertEqual(choice, "Transport")
        self.assertAlmostEqual(confidence, 0.7)


def test_merchant_alone_never_calls_a_classifier():
    with (patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True), patch.object(config, "TYPESAFE_API_KEY", "key"),
          patch.object(config, "RECEIPT_CATEGORY_EMBED_FALLBACK", True),
          patch.object(receipt_category, "_jev_classify") as jev,
          patch.object(receipt_category, "_embedding_classify") as embeddings):
        assert classify_category("Restaurant", [{"description": " "}])[0] == ""
    jev.assert_not_called()
    embeddings.assert_not_called()


@pytest.mark.parametrize("choice,expected", [("Others", "Others"), ("no_suggestion", ""), ("custom", "Body Care")])
def test_jev_distinguishes_no_match_unknown_and_custom(choice, expected):
    categories = receipt_category.category_names(["Body Care"])
    items = [{"description": "Body wash"}]
    with (patch.object(config, "TYPESAFE_CATEGORY_ENABLED", True), patch.object(config, "TYPESAFE_API_KEY", "key"),
          patch("typesafe_sdk.TypeSafeClient") as factory, patch.object(receipt_category, "_embedding_classify") as embed):
        def answer(*, state, questions, **kwargs):
            custom = state["customCategories"]
            assert list(custom.values()) == ["Body Care"]
            key = next(iter(custom)) if choice == "custom" else choice
            assert key in questions["category"].criteria
            return SimpleNamespace(choices={"category": SimpleNamespace(choice=key, confidence=.95)})
        factory.return_value.__enter__.return_value.system_one.side_effect = answer
        assert classify_category("One shop", items, allowed_categories=categories)[0] == expected
    embed.assert_not_called()


def test_embeddings_abstain_and_never_reuse_custom_candidates():
    # Synthetic unit vectors isolate the decision policy from a model download.
    base = (["Food", "Others"], [[1., 0., 0.], [0., 1., 0.]])
    vectors = {"Tools": [0., 0., 1.], "Equipment": [0., 0., 1.], "item": [0., 0., 1.],
               "unclear": [-1., 0., 0.], "ambiguous": [.71, .70, 0.], "edible": [1., 0., 0.]}
    with (patch.object(receipt_category, "_category_vectors", return_value=base),
          patch("app.embeddings.embed_texts", side_effect=lambda texts: [vectors[t] for t in texts])):
        for name in ("Tools", "Equipment"):
            allowed = receipt_category.category_names([name])
            classify = receipt_category._embedding_classify
            assert classify(["item"], allowed)[0] == name
            for descriptions in (["unclear"], ["ambiguous"], ["edible", "item"]):
                assert classify(descriptions, allowed) == ("", 0.0)
    assert base[0] == ["Food", "Others"]


if __name__ == "__main__":
    unittest.main()
