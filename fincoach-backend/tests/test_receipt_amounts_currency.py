"""Backup reader: whole amounts, refunds and foreign currency; and a total that disagrees with its own quote."""
from unittest.mock import patch

import pytest

from app.receipt_extraction import Receipt, normalize_receipt
from app.receipt_ocr import OCRLine, extract_receipt, parse_receipt
from test_receipt_extraction import image, payload

CONFLICT = "Printed payable amounts conflict; please confirm the total."


def read(*rows):
    return parse_receipt([OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", *rows)])


def test_every_thousands_comma_total_matches_the_same_receipt_without_commas():
    for amount in range(1000, 2000):
        assert read(f"TOTAL RM {amount:,}.00")["totalAmount"] == read(f"TOTAL RM {amount}.00")["totalAmount"] == f"{amount}.00"


@pytest.mark.parametrize("row,total", [
    ("TOTAL RM 1,234.50", "1234.50"), ("TOTAL RM1,234.50", "1234.50"), ("TOTAL 12,345.67", "12345.67"),
    ("TOTAL RM 1,234,567.89", "1234567.89"), ("TOTAL RM 18.50", "18.50"), ("TOTAL RM 12,50", "12.50"),
    # Refunds and broken numbers stay empty; they never become a smaller positive expense.
    ("TOTAL RM -1,234.50", ""), ("TOTAL -RM 1,234.50", ""), ("TOTAL -RM50.00", ""), ("TOTAL RM -50.00", ""),
    ("TOTAL 1.234,50", ""), ("TOTAL 1.234.50", ""), ("TOTAL RM 1, 234.50", ""), ("TOTAL RM 12,34.50", ""),
])
def test_totals_are_read_whole_or_left_empty(row, total):
    assert read(row)["totalAmount"] == total


def test_item_prices_keep_their_thousands():
    items = read("LAPTOP 2,499.00", "MOUSE 59.90", "TOTAL RM 2,558.90")["items"]
    assert [(item["description"], item["amount"]) for item in items] == [("LAPTOP", 2499.0), ("MOUSE", 59.9)]


@pytest.mark.parametrize("money,name", [("SGD 19.35", "SGD"), ("SGD19.35", "SGD"), ("USD 19.35", "USD"), ("S$19.35", "S$"),
                                        ("US$ 19.35", "US$"), ("$19.35", "$"), ("€19.35", "€")])
def test_foreign_totals_are_never_shown_as_ringgit(money, name):
    result = read("TEA 19.35", f"TOTAL {money}")
    assert result["totalAmount"] == "" and result["items"] == []
    assert f"Receipt uses {name}; enter the equivalent amount in RM manually before saving." in result["parserWarnings"]


@pytest.mark.parametrize("row", ["TOTAL RM 50.00 (USD 11.20)", "TOTAL MYR 50.00", "TOTAL 50.00"])
def test_ringgit_and_unmarked_totals_do_not_get_a_currency_warning(row):
    assert not [warning for warning in read(row)["parserWarnings"] if "Receipt uses" in warning]


def test_the_warning_reaches_the_app_when_the_image_reader_is_down():
    rows = [OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", "TEA 19.35", "TOTAL SGD 19.35")]
    with patch("app.receipt_ocr.run_paddle_ocr", return_value=rows), patch(
            "app.receipt_extraction.verify_receipt_image", side_effect=RuntimeError()):
        result = extract_receipt(image())
    assert result["totalAmount"] == "" and result["extractionSource"] == "ocr_fallback"
    assert any("Receipt uses SGD" in warning for warning in result["reviewWarnings"])


@pytest.mark.parametrize("quote,total,asks", [
    ("TOTAL RM 1,234.50", "234.50", True), ("TOTAL RM 1,234.50", "1234.50", False), ("Final Amount(MYR) 14.80", "14.80", False),
    ("TOTAL", "14.80", False), ("Subtotal 10.00 Total 14.80", "14.80", False)])
def test_a_total_that_disagrees_with_its_quote_asks_but_is_not_replaced(quote, total, asks):
    data = payload()
    data.update(totalAmount=total, arithmeticCheckApplicable=False)
    data["evidence"]["totalAmount"]["text"] = quote
    result = normalize_receipt(Receipt.model_validate(data))
    assert result["totalAmount"] == total
    assert (CONFLICT in result["reviewWarnings"]) is asks
