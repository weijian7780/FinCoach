"""Fourth review: what a total row totals, every refund wording, labels between two amounts, notices anywhere, and the quote."""
import pytest

from app.receipt_extraction import Receipt, normalize_receipt
from app.receipt_ocr import OCRLine, parse_receipt
from test_receipt_extraction import payload

CONFLICT = "Printed payable amounts conflict; please confirm the total."


def read(*rows):
    return parse_receipt([OCRLine(text, .99) for text in ("KEDAI TEST SDN BHD", "01/12/2026", *rows)])


@pytest.mark.parametrize("row", [
    "TRANSACTION TYPE: REFUND", "TXN TYPE : REFUND", "TYPE REFUND", "REFUND TO CARD", "SALES RETURN", "SALE RETURN", "RETURN", "*** RETURN ***", "GOODS RETURNED", "REFUNDED TO VISA",
    "REFUND APPROVED", "CARD REFUND", "JENIS: BAYARAN BALIK", "PEMULANGAN", "NOTA KREDIT", "CREDIT NOTE NO 123", "REVERSAL", "TRANSACTION REVERSED", "VOID", "VOID SALE", "TRANSACTION VOIDED",
    "TOTAL REFUND", "REFUND NO: 8812", "REFUND RECEIPT #42", "TYPE: RETURN", "JUMLAH BAYARAN BALIK RM 12.30", "REFUND AMOUNT 12.30"])
def test_every_refund_wording_leaves_the_total_empty(row):
    for rows in ((row, "Tea 12.30", "TOTAL RM 12.30", "VISA 12.30"), ("Tea 12.30", "TOTAL RM 12.30", "VISA 12.30", row)):
        result = read(*rows)
        assert result["totalAmount"] == "" and CONFLICT in result["parserWarnings"], rows


@pytest.mark.parametrize("row", [
    "NO REFUND", "NO REFUND WITHOUT RECEIPT", "NON REFUNDABLE", "Goods sold are not refundable", "Refund within 7 days with receipt", "REFUND POLICY: SEE COUNTER", "For refund please keep this receipt",
    "No return or exchange", "Goods sold are not returnable", "EXCHANGE OR REFUND WITHIN 14 DAYS", "Refunds are subject to approval", "TIADA BAYARAN BALIK", "Barang tidak boleh dipulangkan",
    "REFUND 0.00", "TOTAL REFUND RM 0.00", "RETURN TICKET KL-IPOH 12.30", "Thank you, please come again", "Items can be returned in 3 days", "Tiada pemulangan wang"])
def test_a_refund_policy_or_a_zero_refund_is_not_a_refund(row):
    assert read("Tea 12.30", "TOTAL RM 12.30", "VISA 12.30", row)["totalAmount"] == "12.30"


@pytest.mark.parametrize("row", ["TOTAL RM (12.30)", "TOTAL RM(12.30)", "TOTAL (RM 12.30)", "TOTAL (RM) (12.30)", "TOTAL MYR (12.30)", "TOTAL (12.30) RM", "TOTAL (12.30 RM)", "TOTAL [12.30]", "TOTAL RM [12.30]", "TOTAL 12.30 CR", "TOTAL RM 12.30CR", "GRAND TOTAL: ( RM 12.30 )"])
def test_brackets_and_credit_marks_mean_money_going_back(row):
    assert read("Tea 12.30", row, "VISA 12.30")["totalAmount"] == ""


@pytest.mark.parametrize("name", [
    "SERVICE CHARGE", "VAT", "SVC CHG", "SURCHARGE", "DELIVERY FEE", "PACKAGING", "PROCESSING FEE", "COMMISSION", "TOURISM TAX", "DEPOSIT", "POINTS EARNED", "WEIGHT", "LITRES", "KG",
    "SAVINGS TODAY", "MEMBER DISCOUNT", "ROUNDING ADJ", "LEVY", "DONATION", "LOYALTY BALANCE", "SST", "GST 6%", "TIPS", "PENALTY", "ITEMS", "PCS"])
def test_a_total_of_anything_but_the_bill_is_not_the_payable_total(name):
    assert read("Tea 12.30", f"TOTAL {name} RM 1.23" if name not in ("WEIGHT", "LITRES", "KG", "ITEMS", "PCS") else f"TOTAL {name} 1.23")["totalAmount"] == ""
    assert read("Tea 12.30", f"TOTAL {name} 1.23", "TOTAL RM 13.53")["totalAmount"] == "13.53"


@pytest.mark.parametrize("row", ["JUMLAH CAJ PERKHIDMATAN RM 1.23", "JUMLAH CUKAI RM 1.23", "JUMLAH DISKAUN RM 1.23", "JUMLAH BERAT 1.23", "JUMLAH MATA GANJARAN 1.23", "JUMLAH PENGHANTARAN RM 1.23"])
def test_the_same_in_malay(row):
    assert read("Teh 12.30", row)["totalAmount"] == ""


@pytest.mark.parametrize("label", [
    "TOTAL", "GRAND TOTAL", "NETT TOTAL", "NET TOTAL", "TOTAL AMOUNT", "TOTAL AMOUNT DUE", "AMOUNT DUE", "BALANCE DUE", "TOTAL PAYABLE", "AMOUNT PAYABLE", "TOTAL DUE", "TOTAL SALES", "TOTAL SALES (INCL. GST)",
    "TOTAL (INCL SST)", "TOTAL INCL. SERVICE CHARGE", "TOTAL AFTER DISCOUNT", "TOTAL WITH SST", "TOTAL BILL", "BILL TOTAL", "ORDER TOTAL", "TOTAL TO PAY", "TOTAL PAID", "TOTAL PAYMENT", "FINAL TOTAL", "TOTAL PRICE",
    "TOTAL CHARGES", "TOTAL (RM)", "TOTAL RM", "Eat-In Total (incl Tax)", "TOTAL 3 ITEMS", "TOTAL (3 ITEMS)", "TOTAL AFTER ROUNDING", "ROUNDED TOTAL", "INVOICE TOTAL", "SALE TOTAL", "TAKE AWAY TOTAL", "DINE IN TOTAL",
    "TOTAL AMQUNT", "TOTAL PAYABIE", "JUMLAH", "JUMLAH BESAR", "JUMLAH KESELURUHAN", "JUMLAH PERLU DIBAYAR", "JUMLAH BAYAR", "JUMLAH BERSIH", "JUMLAH BAYARAN", "JUMLAH TERMASUK CUKAI", "JUMLAH SELEPAS DISKAUN", "JUMLAH HARGA", "AMAUN PERLU DIBAYAR"])
def test_ordinary_total_wordings_are_still_read(label):
    assert read("Tea 12.30", f"{label} 12.30")["totalAmount"] == "12.30"
    assert read("Tea 12.30", f"{label} RM 1,234.50")["totalAmount"] == "1234.50"


def test_an_unknown_total_is_used_only_when_the_payment_agrees():
    assert read("Tea 12.30", "TOTAL ZORBLAX 12.30")["totalAmount"] == ""
    assert read("Tea 12.30", "TOTAL ZORBLAX 12.30", "VISA 12.30")["totalAmount"] == "12.30"
    assert read("Tea 12.30", "TOTAL ZORBLAX 1.23", "VISA 12.30")["totalAmount"] == "12.30"


@pytest.mark.parametrize("row,price", [
    ("Tea 33.00 RM (10.00 SGD)", 33.0), ("Tea 33.00 RM (SGD 10.00)", 33.0), ("Tea RM 33.00 (10.00 SGD)", 33.0), ("Tea RM33.00/SGD10.00", 33.0), ("Tea 10.00 SGD (33.00 RM)", 33.0), ("Tea (SGD 10.00) RM 33.00", 33.0),
    ("Tea SGD 10.00 RM 33.00", 33.0), ("Tea 33.00 MYR 10.00 SGD", 33.0), ("Tea 10.00 SGD 33.00 RM", 33.0), ("Tea RM 11.00 33.00", 33.0), ("Tea 3 x 11.00 33.00", 33.0), ("Tea 33.00 RM", 33.0)])
def test_each_currency_label_belongs_to_one_amount(row, price):
    result = read(row, "TOTAL RM 33.00")
    assert [item["amount"] for item in result["items"]] == [price]
    total = row.replace("Tea", "TOTAL")
    if "11.00" not in row:
        assert read("Tea 33.00", total)["totalAmount"] == "33.00"


@pytest.mark.parametrize("notice", ["Currency: SGD", "ALL PRICES IN SGD", "Prices are in US dollars", "Amount (SGD)", "SUBTOTAL SGD 10.00", "Currency : S$", "Mata wang: IDR", "PRICE IN BAHT"])
def test_a_currency_notice_counts_wherever_it_is_printed(notice):
    for rows in ((notice, "Tea 10.00", "TOTAL RM 33.00"), ("Tea 10.00", notice, "TOTAL RM 33.00"), ("Tea 10.00", "TOTAL RM 33.00", notice)):
        result = read(*rows)
        assert (result["totalAmount"], result["items"]) == ("33.00", []), rows
    result = read("Tea 10.00", "TOTAL 10.00", notice)
    assert (result["totalAmount"], result["items"]) == ("", [])


@pytest.mark.parametrize("notice", ["WE ACCEPT USD AND SGD", "EXCHANGE RATE 1 SGD = RM 3.30", "Currency: MYR", "All prices in RM", "MONEY CHANGER: USD SGD THB", "Currency exchange available USD SGD"])
def test_other_mentions_of_a_currency_do_not_count(notice):
    result = read("Tea 10.00", "TOTAL 10.00", notice)
    assert result["totalAmount"] == "10.00" and len(result["items"]) == 1


@pytest.mark.parametrize("quote,value,asks", [
    ("TOTAL RM 14.80", "14.80", False), ("Final Amount(MYR) 14.80", "14.80", False), ("14.80", "14.80", False), ("RM 14.80", "14.80", False), ("Total products 1 14.80", "14.80", False), ("合计 14.80", "14.80", False),
    ("TOTAL (INCL 6% SST 0.84) 14.80", "14.80", False), ("Subtotal 10.00 Total 14.80", "14.80", False), ("TOTAL 14.80 CASH 20.00 CHANGE 5.20", "14.80", False), ("Amount Due: RM14.80", "14.80", False), ("NETT 14.80", "14.80", False),
    ("TOTAL REFUND RM 14.80", "", True), ("TOTAL RM -14.80", "", True), ("TOTAL RM (14.80)", "", True), ("TOTAL CAD 14.80", "", True), ("REFUND 14.80", "", True),
    ("TOTAL SERVICE CHARGE RM 14.80", "14.80", True), ("TOTAL RM 10.00 RM 14.80", "14.80", True), ("SUBTOTAL RM 14.80", "14.80", True), ("CASH RM 14.80", "14.80", True), ("CHANGE 14.80", "14.80", True), ("SST 6% 14.80", "14.80", True), ("TOTAL RM 99.00", "14.80", True)])
def test_the_image_reader_is_verified_only_when_its_quote_is_a_payable_total(quote, value, asks):
    data = payload()
    data["evidence"]["totalAmount"]["text"] = quote
    result = normalize_receipt(Receipt.model_validate(data))
    assert result["totalAmount"] == value
    assert bool(result["reviewWarnings"]) is asks and (result["verificationStatus"] == "verified") is not asks


@pytest.mark.parametrize("rows,total", [
    (("12.30 TOTAL",), "12.30"), (("1.23 TOTAL SERVICE CHARGE",), ""), (("RM 1.23 JUMLAH DISKAUN",), ""), (("TOTAL RN 12.30",), "12.30"), (("SERVICE CHARGE TOTAL 1.23",), ""), (("TOTAL", "SERVICE CHARGE", "1.23"), ""),
    (("Returned items: 1", "TOTAL 12.30", "VISA 12.30"), ""), (("AMOUNT RETURNED 12.30", "VISA 12.30"), ""), (("TOTAL 12.30", "CASH 20.00", "AMOUNT RETURNED 7.70"), "12.30"),
    (("TOTAL PAID BACK 12.30",), ""), (("TOTAL OWED TO CUSTOMER 12.30",), ""), (("TOTAL PRE-AUTH 12.30",), "")])
def test_more_layouts_found_while_checking(rows, total):
    assert read("Tea 12.30", *rows)["totalAmount"] == total


@pytest.mark.parametrize("row", ["DISCOUNT 2.00", "LESS VOUCHER 2.00", "DISKAUN AHLI 2.00", "YOU SAVED 2.00", "AMOUNT 12.30"])
def test_a_reduction_is_not_a_purchase(row):
    assert [item["description"] for item in read("Tea 12.30", row, "TOTAL 10.30")["items"]] == ["Tea"]
