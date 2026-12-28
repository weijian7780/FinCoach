"""Sixth review: the meaning of the whole line, in Latin letters, Chinese and other scripts, and cancelled sales."""
from unittest.mock import patch

import pytest

from app.receipt_extraction import Receipt, normalize_receipt
from app.receipt_ocr import OCRLine, extract_receipt, parse_receipt
from test_receipt_extraction import image, payload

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
    "UNIT PRICE RM 14.80", "UNIT PRICE 14.80", "PRICE RM 14.80", "SALE PRICE 14.80", "HARGA 14.80", "HARGA SEUNIT RM 14.80", "ITEM 14.80", "PRODUCT RM 14.80", "ORDER 14.80", "TRANSACTION RM 14.80", "RECEIPT 14.80", "TODAY 14.80",
    "UNIT AMOUNT 14.80", "ITEM TOTAL RM 14.80", "BALANCE 14.80", "PAY LATER 14.80", "UNPAID 14.80", "PAYMENT RECEIVED 14.80", "14.80 PRICE", "14.80 UNIT PRICE",
    "小计 14.80", "小計 14.80", "小 计 14.80", "找零 14.80", "找赎 14.80", "折扣 14.80", "优惠 14.80", "服务费 14.80", "税 14.80", "单价 14.80", "數量 14.80", "现金 14.80", "积分 14.80", "余额 14.80", "合计优惠 14.80", "数量合计 14.80", "税额合计 14.80",
    "TOTAL 小计 14.80", "小计 SUBTOTAL RM 14.80", "14.80 小计", "小计：14.80", "小计:RM14.80", "苹果 14.80", "茶 RM 14.80", "未税总额 14.80", "ราคา 14.80", "السعر 14.80", "விலை 14.80", "가격 14.80"])
def test_a_line_about_something_else_never_verifies(quote):
    result = quoted(quote)
    assert result["verificationStatus"] != "verified" and result["reviewRequired"] and result["reviewWarnings"]
    assert result["totalAmount"] == "14.80"


@pytest.mark.parametrize("quote", ["退款 14.80", "退 款：RM 14.80", "退款 REFUND 14.80", "退货 14.80", "退还 14.80", "交易取消 14.80", "已作废 14.80", "冲正 14.80", "退款合计 14.80", "TOTAL 退款 14.80",
                                   "TRANSACTION VOIDED RM 14.80", "VOID SALE 14.80", "SALE CANCELLED 14.80", "ORDER CANCELED RM 14.80", "TRANSAKSI DIBATALKAN 14.80"])
def test_money_going_back_is_blank_and_flagged(quote):
    result = quoted(quote)
    assert result["totalAmount"] == "" and result["verificationStatus"] != "verified" and result["reviewRequired"] and CONFLICT in result["reviewWarnings"]


@pytest.mark.parametrize("quote", [
    "TOTAL RM 14.80", "JUMLAH RM 14.80", "合计 14.80", "合計 14.80", "合 计 ： 14.80", "合计：１４．８０", "总计 RM14.80", "總計 14.80", "总额 14.80", "应付 14.80", "应付金额 14.80", "实付 14.80", "总计(含税) 14.80", "折后总计 14.80", "共计 14.80 元",
    "TOTAL 合计 RM 14.80", "合计 TOTAL 14.80", "14.80 合计", "合计 令吉 14.80", "金额 14.80", "付款金额 14.80", "信用卡 14.80", "合计含服务费 14.80", "மொத்தம் 14.80", "المجموع 14.80", "مجموع 14.80", "ยอดรวม 14.80", "합계 14.80", "合計（税込）14.80",
    "14.80", "RM 14.80", "RM14.80", "TOTAL PRICE 14.80", "JUMLAH HARGA RM 14.80", "BILL 14.80", "AMOUNT 14.80", "NETT 14.80", "VISA 14.80", "Payment successful RM14.80", "TOTAL SALE PRICE 14.80"])
def test_payable_totals_in_every_supported_form_still_verify(quote):
    result = quoted(quote)
    assert (result["totalAmount"], result["verificationStatus"], result["reviewWarnings"]) == ("14.80", "verified", [])


SALE = ("Meal 12.30", "TOTAL RM 12.30", "VISA 12.30")


@pytest.mark.parametrize("row", [
    "TRANSACTION VOIDED", "TRANSACTION VOIDED RM 12.30", "VOID TRANSACTION RM 12.30", "VOID SALE 12.30", "SALE VOID RM12.30", "VOIDED RM 12.30", "VOID 12.30", "*** VOID ***", "SALE CANCELLED", "ORDER CANCELLED RM 12.30",
    "TRANSACTION CANCELED", "CANCELLED", "THIS ORDER HAS BEEN CANCELLED", "BILL CANCELLED", "TRANSAKSI DIBATALKAN", "BATAL", "RESIT DIBATALKAN RM 12.30", "退款", "退 款", "退款 12.30", "退款成功", "退货", "交易取消", "交易已取消", "订单取消",
    "作废", "已作废", "撤销", "退款 REFUND", "VOID TEA RM 12.30"])
def test_a_cancelled_or_refunded_sale_is_never_an_expense(row):
    for rows in ((*SALE, row), (row, *SALE)):
        result = read(*rows)
        assert result["totalAmount"] == "" and CONFLICT in result["parserWarnings"], rows


@pytest.mark.parametrize("row", [
    "VOID TEA RM 3.00", "VOID 1 TEA 3.00", "TEA VOID 3.00", "CANCEL TEA 3.00", "CANCELLED ITEM: TEA 3.00", "VOIDED ITEMS: 1", "BATAL TEH 3.00", "取消 茶 3.00", "CARD TYPE: CREDIT", "TRANSACTION TYPE: SALE", "NO CANCELLATION", "CANCELLATION POLICY: 24 HOURS",
    "No refund after cancellation", "Orders cannot be cancelled", "Pesanan tidak boleh dibatalkan", "概不退款", "恕不退款", "不可取消", "7天内可退款", "凭单退款", "货物出门 概不退换", "退款请联系客服", "谢谢惠顾", "欢迎光临", "合计 12.30", "小计 12.30", "找零 7.70"])
def test_an_ordinary_sale_keeps_its_total(row):
    assert total(*SALE, row) == "12.30"
    assert total(row, *SALE) == "12.30"


@pytest.mark.parametrize("rows,amount,items", [
    (("茶 5.00", "饭 7.30", "合计 12.30"), "12.30", ["茶", "饭"]), (("茶 5.00", "饭 7.30", "小计 12.30", "折扣 2.00", "应付 RM 10.30"), "10.30", ["茶", "饭"]), (("茶 12.30", "总计：RM12.30", "现金 20.00", "找零 7.70"), "12.30", ["茶"]),
    (("茶 12.30", "合计", "12.30"), "12.30", ["茶"]), (("茶 12.30", "合计 -12.30", "VISA 12.30"), "", ["茶"]), (("茶 12.30", "优惠合计 2.00"), "", ["茶"]), (("茶 12.30", "数量合计 3.00"), "", ["茶"]), (("茶 12.30", "合计 人民币 12.30"), "", []),
    (("Tea 12.30", "TOTAL 合计 RM 12.30"), "12.30", ["Tea"])])
def test_chinese_rows_mean_the_same_in_the_backup_reader(rows, amount, items):
    result = read(*rows)
    assert result["totalAmount"] == amount and [item["description"] for item in result["items"]] == items


def test_a_refund_seen_by_the_text_reader_stops_automatic_verification():
    for row, verified in (("REFUND", False), ("TRANSACTION VOIDED RM 14.80", False), ("退款", False), ("NO REFUND WITHOUT RECEIPT", True), ("VOID TEA 3.00", True)):
        rows = [OCRLine(text, .99) for text in ("TOTAL RM 14.80", row)]
        with patch("app.receipt_ocr.run_paddle_ocr", return_value=rows), patch("app.receipt_extraction.verify_receipt_image", return_value=payload()):
            result = extract_receipt(image())
        assert result["totalAmount"] == "14.80"
        assert (result["verificationStatus"] == "verified", result["reviewRequired"], CONFLICT in result["reviewWarnings"]) == (verified, not verified, not verified), row


def test_a_chinese_card_row_is_a_payment_and_not_a_total():
    assert total("茶 12.30", "信用卡 12.30") == "12.30" and total("茶 12.30", "合计 12.30", "微信支付 12.30") == "12.30"
    assert total("茶 12.30", "TOTAL 0.00", "信用卡 12.30") == "" and total("茶 12.30", "合计 -12.30", "支付宝 12.30") == ""
    assert total("茶 12.30", "信用卡优惠 2.00") == "" and total("茶 12.30", "合计 12.30", "信用卡手续费 0.50") == "12.30"


def test_a_refund_row_is_not_a_purchase():
    assert [item["description"] for item in read("REFUND 12.30 RM", "Tea 12.30", "退款 12.30", "TOTAL 12.30")["items"]] == ["Tea"]


def test_a_type_field_counts_with_an_amount_but_change_given_does_not():
    assert total(*SALE, "TYPE: RETURN RM 5.00") == "" and total("TXN TYPE: VOID RM 12.30", *SALE) == ""
    assert total("Tea 12.30", "TOTAL 12.30", "CASH 20.00", "RETURN 7.70") == "12.30"
