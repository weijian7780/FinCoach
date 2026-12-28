"""Third review: tax beside the total, refunds beside a card payment, every currency, and each item's own currency."""
import time

import pytest

from app.receipt_extraction import Receipt, normalize_receipt
from app.receipt_ocr import OCRLine, parse_receipt
from test_receipt_extraction import payload

UNPRICED = "Some purchased items have a missing or unreadable price; check the image and add them manually if needed."


def read(*rows):
    return parse_receipt([OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", *rows)])


def total(*rows):
    return read(*rows)["totalAmount"]


@pytest.mark.parametrize("row", [
    "TOTAL RM 50.00 INCL SST RM 3.00", "TOTAL RM 50.00 (INCL SST RM 3.00)", "TOTAL 50.00 INCL SST 3.00", "TOTAL RM 50.00 INCLUSIVE OF 6% SST RM 3.00",
    "TOTAL (INCL SST 3.00) RM 50.00", "TOTAL (INCL 6.00% SST 3.00) RM 50.00", "TOTAL RM 50.00 (6.00% SST 3.00)", "TOTAL RM 50.00 INCL SERVICE CHARGE RM 5.00 SST RM 3.00", "JUMLAH RM 50.00 TERMASUK CUKAI RM 3.00",
    "TOTAL RM 50.00 INCL ROUNDING 0.02", "TOTAL RM 50.00 INCL DISCOUNT -5.00", "TOTAL RM 50.00 RM 50.00", "TOTAL INCL SST RM 50.00"])
def test_the_payable_amount_is_not_the_tax_beside_it(row):
    assert total("TEA 47.00", row) == "50.00"


@pytest.mark.parametrize("row", ["TOTAL INCL SST RM 3.00 RM 50.00", "TOTAL RM 50.00 RM 3.00", "TOTAL 50.00 47.00"])
def test_two_possible_totals_on_one_row_are_left_to_the_user(row):
    assert total("TEA 47.00", row) == ""


@pytest.mark.parametrize("row", ["TOTAL DISCOUNT RM 5.00", "TOTAL SAVINGS RM 5.00", "TOTAL SAVED RM 5.00", "JUMLAH DISKAUN RM 5.00", "TOTAL POINTS 5.00", "TOTAL REBATE RM 5.00"])
def test_a_total_of_something_else_is_not_the_total(row):
    assert total("TEA 50.00", row) == ""
    assert total("TEA 50.00", row, "TOTAL RM 45.00") == "45.00"
    assert total("TEA 50.00", "TOTAL AFTER DISCOUNT RM 45.00") == "45.00"


@pytest.mark.parametrize("pay", ["VISA 12.30", "VISA RM 12.30", "MASTERCARD 12.30", "CARD PAYMENT RM 12.30", "AMOUNT PAID 12.30"])
@pytest.mark.parametrize("row", ["TOTAL RM -12.30", "TOTAL - RM 12.30", "TOTAL −RM 12.30", "TOTAL RM 12.30-", "TOTAL (12.30)", "TOTAL (RM 12.30)", "TOTAL REFUND RM 12.30",
                                 "REFUND RM 12.30", "GRAND TOTAL -12.30", "TOTAL - RM 12 .30"])
def test_a_refund_never_becomes_an_expense_through_the_card_line(row, pay):
    assert total("TEA 12.30", row, pay) == ""
    assert total("TEA 12.30", pay, row) == ""


@pytest.mark.parametrize("rows", [
    ("REFUND", "TEA 12.30", "TOTAL RM 12.30"), ("*** REFUND RECEIPT ***", "TEA 12.30", "TOTAL 12.30", "VISA 12.30"), ("CREDIT NOTE", "TEA 12.30", "TOTAL 12.30"),
    ("TEA 12.30", "TOTAL 12.30", "VISA -12.30"), ("TEA 12.30", "TOTAL", "RM -12.30", "VISA 12.30"), ("TEA 12.30", "TOTAL 12.30", "GRAND TOTAL -12.30")])
def test_refund_receipts_leave_the_total_to_the_user(rows):
    result = read(*rows)
    assert result["totalAmount"] == "" and result["parserWarnings"]


@pytest.mark.parametrize("rows", [
    ("TEA 12.30", "TOTAL RM 12.30", "VISA 12.30", "NO REFUND WITHOUT RECEIPT"), ("TEA 12.30", "TOTAL RM 12.30", "Goods sold are not refundable"),
    ("TEA 12.32", "ROUNDING -0.02", "TOTAL RM 12.30"), ("TEA 15.00", "DISCOUNT -2.70", "TOTAL RM 12.30", "VISA 12.30"), ("TEA 12.30", "TOTAL RM 12.30", "CASH 20.00", "CHANGE -7.70")])
def test_ordinary_receipts_are_not_mistaken_for_refunds(rows):
    assert total(*rows) == "12.30"


CODES = "CAD CHF AUD NZD JPY CNY RMB HKD TWD KRW INR IDR THB PHP VND BND SGD USD EUR GBP SEK NOK DKK ZAR AED SAR QAR TRY BRL MXN PLN LKR PKR BDT NPR MMK KHR LAK MOP BHD".split()


@pytest.mark.parametrize("label", [*CODES, *(code.lower() for code in ("CAD", "SGD")), "C$", "CA$", "NZ$", "R$", "S$", "$", "€", "£", "¥", "₹", "₺", "₽", "₫", "₱", "฿", "Rs.", "Rp", "kr"])
def test_every_other_currency_leaves_the_ringgit_fields_empty(label):
    for rows in ((f"TOTAL {label} 19.35",), (f"TOTAL {label}19.35",), (f"TOTAL 19.35 {label}",), (f"TOTAL ({label}) 19.35",), ("TOTAL", f"{label} 19.35")):
        result = read("TEA 19.35", *rows)
        assert (result["totalAmount"], result["items"]) == ("", []), rows
        assert any(warning.startswith("Receipt uses ") for warning in result["parserWarnings"]), rows


@pytest.mark.parametrize("rows,items", [
    (("Currency: SGD", "Tea SGD 10.00", "TOTAL RM 33.00"), []),
    (("Currency: SGD", "Tea 10.00", "TOTAL RM 33.00"), []),
    (("Tea USD 10.00", "TOTAL RM 45.00"), []),
    (("Tea (PEN 10.00)", "Bun PEN5.00", "TOTAL RM 45.00"), []),
    (("Tea TRY 10.00", "Bun 5.00 TOP", "TOTAL RM 45.00"), []),
    (("Tea CAD 10.00", "Bun 5.00", "TOTAL RM 45.00"), []),
    (("Tea USD 10.00", "Bun RM 5.00", "TOTAL RM 45.00"), [("Bun", 5.0)]),
    (("Tea RM 10.00 (USD 2.20)", "Bun USD 1.10 RM 5.00", "TOTAL RM 15.00"), [("Tea", 10.0), ("Bun", 5.0)]),
])
def test_each_item_is_kept_only_when_its_price_is_ringgit(rows, items):
    result = read(*rows)
    assert result["totalAmount"] == rows[-1].split()[-1]
    assert [(item["description"], item["amount"]) for item in result["items"]] == items
    assert UNPRICED in result["parserWarnings"] or len(items) == 2


def test_a_very_long_row_is_read_quickly():
    started = time.perf_counter()
    for row in ("TOTAL " + "5.00 " * 400, "TOTAL " + "(SGD 5.00) " * 200, "price " + "a " * 2000, "TOTAL " + "$" * 2000):
        read(row, "TOTAL RM 5.00")
    assert time.perf_counter() - started < 5


@pytest.mark.parametrize("name", ["PEN", "CUP", "MOP", "GEL", "TOP", "MAD HATTER CUP", "RON 95 PETROL", "BOB", "LAK LAK", "AMD FAN"])
def test_product_names_that_look_like_currency_codes_stay_items(name):
    result = read(f"{name} 5.00", "TEA 2 RM 2.50 5.00", "TOTAL RM 10.00")
    assert result["totalAmount"] == "10.00"
    assert [item["amount"] for item in result["items"]] == [5.0, 5.0]


@pytest.mark.parametrize("quote,asks", [("TOTAL RM 50.00 INCL SST RM 3.00", False), ("TOTAL RM 3.00 INCL SST RM 50.00", True), ("TOTAL RM -50.00", True), ("TOTAL CAD 50.00", True), ("Subtotal 47.00 Total 50.00", False)])
def test_the_image_reader_asks_when_its_quote_says_otherwise(quote, asks):
    data = payload()
    data.update(totalAmount="50.00", arithmeticCheckApplicable=False)
    data["evidence"]["totalAmount"]["text"] = quote
    result = normalize_receipt(Receipt.model_validate(data))
    # Money going back or in another currency is not kept as a ringgit expense at all.
    assert result["totalAmount"] == ("" if "-" in quote or "CAD" in quote else "50.00")
    assert bool(result["reviewWarnings"]) is asks
