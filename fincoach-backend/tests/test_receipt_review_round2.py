"""Second review: mixed currencies, currency named elsewhere, spaced minus signs and broken thousands."""
import pytest

from app.receipt_ocr import OCRLine, parse_receipt


def read(*rows):
    return parse_receipt([OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", *rows)])


def currency_warning(result):
    return [warning for warning in result["parserWarnings"] if warning.startswith("Receipt uses ")]


@pytest.mark.parametrize("row", [
    "TOTAL RM 50.00 (USD 11.20)", "TOTAL RM50.00 USD11.20", "TOTAL USD 11.20 (RM 50.00)", "TOTAL MYR 50.00 (USD 11.20)",
    "TOTAL 11.20 USD RM 50.00", "TOTAL RM 50.00 / S$15.10", "TOTAL RM 50.00 (INCL SST RM 3.00)", "TOTAL 50.00 (INCL SST 3.00)"])
def test_the_ringgit_amount_is_used_when_both_are_printed(row):
    result = read("TEA RM 50.00 (USD 11.20)", row)
    assert result["totalAmount"] == "50.00"
    assert [item["amount"] for item in result["items"]] == [50.0]
    assert not currency_warning(result)


@pytest.mark.parametrize("rows", [
    ("Currency: SGD", "Tea 19.35", "TOTAL 19.35"), ("All prices in USD", "Tea 19.35", "TOTAL 19.35"),
    ("Item Price (SGD)", "Tea 19.35", "TOTAL 19.35"), ("Tea SGD 19.35", "TOTAL 19.35"), ("Tea $19.35", "TOTAL 19.35"),
    ("Tea 19.35", "TOTAL SGD", "19.35"), ("Tea 19.35", "TOTAL (SGD) 19.35"), ("Tea 19.35", "TOTAL 19.35 SGD"),
    ("Tea 19.35", "TOTAL 19.35", "VISA SGD 19.35"), ("Tea 19.35", "TOTAL 63.90 (SGD 19.35)"),
    ("Tea 19.35", "TOTAL SGD 19.35 (1 SGD = RM 3.30)"), ("Currency: SGD", "Tea 19.35")])
def test_a_foreign_receipt_never_fills_ringgit_fields(rows):
    result = read(*rows)
    assert result["totalAmount"] == "" and result["items"] == []
    assert len(currency_warning(result)) == 1


@pytest.mark.parametrize("rows", [
    ("Currency: MYR", "Tea 19.35", "TOTAL 19.35"), ("Tea 19.35", "TOTAL 19.35"), ("Tea RM 19.35", "TOTAL 19.35"),
    ("USD CABLE 19.35", "TOTAL RM 19.35"), ("Currency: SGD", "Tea 19.35", "TOTAL RM 19.35")])
def test_ringgit_receipts_are_still_filled(rows):
    assert read(*rows)["totalAmount"] == "19.35"


@pytest.mark.parametrize("row", [
    "TOTAL - RM 1,234.50", "TOTAL −RM 1,234.50", "TOTAL − RM 1,234.50", "TOTAL –RM 1,234.50", "TOTAL — RM 1,234.50", "TOTAL -MYR 1,234.50",
    "TOTAL -  RM 1,234.50", "TOTAL RM −1,234.50", "TOTAL RM 1,234.50-", "TOTAL (1,234.50)", "TOTAL (RM 1,234.50)",
    "TOTAL REFUND RM 1,234.50", "TOTAL RM 1 234.50", "TOTAL RM 1,  234.50", "TOTAL RM 1 ,234.50", "TOTAL RM 1, 234.50",
    "TOTAL RM 12 345.67", "TOTAL 1 234.50", "TOTAL RM 1. 234.50"])
def test_refunds_and_broken_numbers_leave_the_total_empty(row):
    assert read("TEA 5.00", row)["totalAmount"] == ""


def test_a_broken_total_never_borrows_the_next_number():
    assert read("TEA 5.00", "TOTAL RM 1 234.50", "5.50")["totalAmount"] == ""
    assert read("TEA 5.00", "TOTAL -", "RM 5.50")["totalAmount"] == ""


@pytest.mark.parametrize("rows,total", [
    (("TEA 5.00", "TOTAL : RM 5.00"), "5.00"), (("TEA 5.00", "TOTAL :- RM 5.00"), "5.00"), (("TEA 5.00", "TOTAL", "RM 5.00"), "5.00"),
    (("LAPTOP 234.50", "Total products 1 234.50"), "234.50"), (("TEA 5.00", "TOTAL INCL 6.00% SST", "5.30"), "5.30"),
    (("TEA 5.00", "TOTAL RM 5.00", "CASH RM 10.00", "CHANGE RM 5.00"), "5.00")])
def test_ordinary_totals_still_read(rows, total):
    assert read(*rows)["totalAmount"] == total


def test_a_dash_between_an_item_and_its_price_is_not_a_minus():
    items = read("TEH TARIK - RM 2.50", "LAPTOP 1 234.50", "TOTAL RM 237.00")["items"]
    assert [item["amount"] for item in items] == [2.5, 234.5]
