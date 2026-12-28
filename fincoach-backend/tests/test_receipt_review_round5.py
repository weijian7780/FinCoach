"""Fifth review: proof for the image reader's total, units, payment rows, zero totals, refund context and currency fields."""
import pytest

from app.receipt_extraction import Receipt, normalize_receipt
from app.receipt_ocr import OCRLine, parse_receipt
from test_receipt_extraction import payload

CONFLICT = "Printed payable amounts conflict; please confirm the total."


def read(*rows):
    return parse_receipt([OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", *rows)])


def total(*rows):
    return read(*rows)["totalAmount"]


def quoted(text):
    data = payload()
    data["evidence"]["totalAmount"]["text"] = text
    return normalize_receipt(Receipt.model_validate(data))


@pytest.mark.parametrize("quote", [
    "TOTAL RM 0.00", "TOTAL 0.00", "TOTAL", "Total:", "TOTAL RM 1 234.50", "TOTAL 1.234.50", "TOTAL WEIGHT 14.80", "TOTAL 14.80 KG", "TOTAL 14.80 POINTS", "TOTAL QTY 14.80", "TOTAL ITEMS 14.80", "Tea 14.80",
    "Tea RM 14.80", "VISA DISCOUNT 14.80", "SERVICE CHARGE 14.80", "THANK YOU", "TOTAL SAVED 14.80", "TOTAL 14.80 DISCOUNT", "BALANCE POINTS 14.80", "Unit price 14.80 / KG"])
def test_an_answer_without_proof_is_kept_for_review_and_never_verified(quote):
    result = quoted(quote)
    assert result["totalAmount"] == "14.80"
    assert result["verificationStatus"] != "verified" and result["reviewRequired"] and result["reviewWarnings"]


@pytest.mark.parametrize("quote", [
    "TOTAL RM 14.80", "Total: RM14.80", "TOTAL (RM) 14.80", "JUMLAH(RM) 14.80", "Grand Total (Incl. Tax) : 14.80", "AMOUNT DUE (MYR) 14.80", "Nett Amt 14.80", "TOTAL ROUNDED 14.80", "Bill Amount 14.80", "Total Fare RM 14.80",
    "TRANSACTION AMOUNT RM 14.80", "Transfer Amount RM 14.80", "You paid RM 14.80", "Payment successful RM14.80", "AMOUNT PAID 14.80", "Total Payable 14.80", "14.80", "RM 14.80", "RM14.80", "合计 14.80", "總計 RM14.80", "مجموع 14.80",
    "TOTAL 3 ITEMS 14.80", "TOTAL 14.80 INCL SST", "TOTAL 14.80 (INCL. 6% SST 0.84)", "TOTAL SALES 14.80 CASH 20.00 CHANGE 5.20", "Jumlah Perlu Dibayar RM 14.80", "TOTAL 3.00 KG RM 14.80", "14.80 TOTAL"])
def test_ordinary_quotes_are_still_verified(quote):
    result = quoted(quote)
    assert (result["totalAmount"], result["verificationStatus"], result["reviewWarnings"]) == ("14.80", "verified", [])


@pytest.mark.parametrize("unit", ["KG", "kg", "KGS", "G", "GM", "LITRE", "LITRES", "LTR", "L", "ML", "POINTS", "PTS", "PCS", "PC", "ITEMS", "UNITS", "MATA", "HOURS", "KM", "PAX", "NIGHTS", "ZORBLAX"])
def test_a_quantity_is_not_money(unit):
    for row in (f"TOTAL 4.00 {unit}", f"TOTAL 4.00{unit}", f"4.00 {unit} TOTAL", f"JUMLAH 4.00 {unit}"):
        assert total("Tea 12.30", row) == "", row
        assert total("Tea 12.30", row, "TOTAL RM 12.30") == "12.30", row
    assert total("Tea 12.30", f"TOTAL 4.00 {unit} RM 12.30") in ("12.30", "")
    assert total("Tea 12.30", f"TOTAL 4.00 {unit}", "5.50") == ""


def test_an_item_price_is_not_its_weight():
    result = read("BEEF 1.25 KG 30.00", "FISH 20.00 0.50 KG", "RICE 5.00 KG RM 32.00", "TOTAL RM 82.00")
    assert [item["amount"] for item in result["items"]] == [30.0, 20.0, 32.0]


@pytest.mark.parametrize("row", [
    "VISA SERVICE FEE RM 4.00", "VISA DISCOUNT RM 4.00", "MASTERCARD CASHBACK 4.00", "VISA REBATE 4.00", "CARD PAYMENT FEE 4.00", "VISA POINTS 4.00", "AMEX SURCHARGE 4.00", "VISA PROMO 4.00", "VISA RM 4.00 DISCOUNT", "VISA 4.00 POINTS",
    "AMOUNT PAID TO DATE POINTS 4.00", "VISA CARD BALANCE 4.00", "VISA TIPS 4.00", "VISA DEPOSIT 4.00"])
def test_a_card_row_about_something_else_is_not_the_payment(row):
    assert total("Tea 12.30", row) == ""
    assert total("Tea 12.30", "TOTAL RM 12.30", row) == "12.30"


@pytest.mark.parametrize("row", [
    "VISA 12.30", "VISA RM 12.30", "VISA CREDIT 12.30", "VISA DEBIT RM12.30", "VISA PAYWAVE 12.30", "VISA ENDING 1234 12.30", "VISA XXXX1234 12.30", "VISA ************1234 RM 12.30", "MASTERCARD CONTACTLESS 12.30", "MASTER CARD 12.30",
    "CARD PAYMENT 12.30", "CARD PAYMENT (VISA) 12.30", "AMOUNT PAID RM 12.30", "AMOUNT CHARGED: 12.30", "PAID AMOUNT 12.30", "AMEX 12.30", "VISA/MASTER 12.30", "VISA SALE 12.30", "VISA APPROVED 12.30"])
def test_ordinary_card_rows_are_still_the_payment(row):
    assert total("Tea 12.30", row) == "12.30"
    assert total("Tea 12.30", "TOTAL RM 12.30", row) == "12.30"


def test_a_zero_total_is_not_overruled_by_a_payment():
    for zero in ("TOTAL RM 0.00", "TOTAL 0.00", "GRAND TOTAL: RM0.00", "JUMLAH 0.00"):
        result = read("Tea 12.30", zero, "VISA 12.30")
        assert result["totalAmount"] == "" and CONFLICT in result["parserWarnings"]
    assert total("Tea 12.30", "TOTAL 0.00", "5.50") == ""
    for zero in ("BALANCE DUE 0.00", "AMOUNT DUE RM 0.00", "TOTAL DUE 0.00", "TOTAL DISCOUNT 0.00", "TOTAL ROUNDING 0.00", "TOTAL OUTSTANDING 0.00"):
        assert total("Tea 12.30", "VISA 12.30", zero) == "12.30", zero
        assert total("Tea 12.30", "TOTAL 12.30", "VISA 12.30", zero) == "12.30", zero


@pytest.mark.parametrize("row", [
    "FULL REFUND FOR ORDER #42", "REFUND FOR ORDER 42", "PARTIAL REFUND", "REFUND FOR INVOICE A1", "REFUND WILL BE CREDITED IN 7 DAYS", "REFUND APPROVED - PLEASE KEEP THIS SLIP", "REFUND SUCCESSFUL", "REFUND TO VISA WITHIN 3 DAYS",
    "TRANSACTION TYPE: REFUND", "TXN TYPE: VOID", "TRANSACTION TYPE : REVERSAL", "TYPE: SALES RETURN", "ORDER REFUNDED", "YOUR ORDER HAS BEEN REFUNDED", "REFUND ISSUED TO CARD", "REFUND FOR DAMAGED ITEM"])
def test_a_real_refund_is_recognised_in_context(row):
    for rows in ((row, "Tea 12.30", "TOTAL RM 12.30", "VISA 12.30"), ("Tea 12.30", "TOTAL RM 12.30", "VISA 12.30", row)):
        assert total(*rows) == "", rows


@pytest.mark.parametrize("row", [
    "CARD TYPE: CREDIT", "CARD TYPE : DEBIT", "ACCOUNT TYPE: CREDIT", "PAYMENT TYPE: CREDIT CARD", "TRANSACTION TYPE: SALE", "TYPE: CREDIT", "JENIS KAD: KREDIT", "ORDER TYPE: TAKE AWAY", "For refund, bring this receipt", "FOR ANY REFUND PLEASE CALL US",
    "NO CASH REFUND", "NO REFUND FOR SALE ITEMS", "REFUND POLICY APPLIES", "Items can be refunded within 7 days", "Refund only with receipt", "STRICTLY NO REFUND", "Sorry, no refunds", "Refund is not allowed", "Deposit is non-refundable", "ALL SALES FINAL. NO REFUND FOR ORDER ERRORS",
    "Money will be refunded if item is defective", "Tiada bayaran balik untuk pesanan"])
def test_a_sale_is_not_mistaken_for_a_refund(row):
    assert total("Tea 12.30", "TOTAL RM 12.30", "VISA 12.30", row) == "12.30"
    assert total(row, "Tea 12.30", "TOTAL RM 12.30") == "12.30"


@pytest.mark.parametrize("notice", ["Currency: BHD", "CURRENCY BHD", "Currency code: PEN", "Currency: TOP", "ALL PRICES IN BHD", "Amount (BHD)", "Price (PEN)", "Mata wang: BHD", "Currency: cad"])
def test_an_explicit_currency_field_counts_for_every_code(notice):
    for rows in ((notice, "Tea 10.00", "TOTAL 10.00"), ("Tea 10.00", "TOTAL 10.00", notice)):
        result = read(*rows)
        assert (result["totalAmount"], result["items"]) == ("", []), rows


@pytest.mark.parametrize("row", ["ABC TRADING SDN BHD", "TOTAL FOOD SDN BHD", "PRICE CUTTER SDN. BHD.", "AMOUNT TOP UP", "PRICE OF CUP AND PEN"])
def test_a_company_or_product_name_is_not_a_currency_field(row):
    result = read(row, "Tea 10.00", "TOTAL 10.00")
    assert result["totalAmount"] == "10.00" and len(result["items"]) == 1


@pytest.mark.parametrize("name", ["TRANSACTION AMOUNT", "BILL AMOUNT", "FINAL AMOUNT", "NETT AMOUNT", "NET AMOUNT", "PURCHASE AMOUNT", "TRANSFER AMOUNT", "SALES AMOUNT", "PAYMENT AMOUNT", "ORDER AMOUNT", "INVOICE AMOUNT", "AMOUNT TO PAY"])
def test_a_bill_named_as_an_amount_is_a_total_and_not_a_purchase(name):
    result = read("Tea 12.30", f"{name} RM 12.30")
    assert result["totalAmount"] == "12.30" and [item["description"] for item in result["items"]] == ["Tea"]
    assert total("Tea 12.30", f"{name} RM (12.30)", "VISA 12.30") == ""


def test_an_exchange_rate_is_not_a_purchase():
    assert [item["description"] for item in read("Tea 12.30", "EXCHANGE RATE 1 SGD = RM 3.30", "KADAR TUKARAN USD 4.40", "TOTAL RM 12.30")["items"]] == ["Tea"]


def test_a_quoted_count_is_no_proof_even_with_a_currency():
    assert quoted("TOTAL QTY RM 14.80")["verificationStatus"] != "verified"
    assert quoted("TOTAL QTY 3 RM 14.80")["verificationStatus"] == "verified"
