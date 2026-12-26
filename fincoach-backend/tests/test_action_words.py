"""Describing the user's records is not a claim that FinCoach did something. Offline, no AI."""

import pytest

from app.rag.action_policy import ground_unverified_action_claim, is_unverified_action_claim

DESCRIBES = [
    "Food is the largest category recorded.", "Transport is the only category recorded.", "Your recorded spending is RM1,252.",
    "You have 27 transactions recorded this month.", "The largest category recorded is Food.", "Transactions recorded this month total RM1,252.00.",
    "There are 13 Food transactions recorded in December.", "The biggest transaction recorded was RM129.90.",
    "Only one transaction is recorded for Rent.", "Only one transaction has been recorded for Rent.", "You have no savings goal recorded.",
    "No budget is set for this month.", "The records saved so far cover 26 days.", "Every category recorded went up.", "A category limit was set for Food.",
    "Food has the most transactions recorded, 13 in all.", "Three categories have a budget set.", "With 27 transactions recorded, December is your busiest month.",
    "Your report is based on the transactions recorded in December.", "The one category added this month is Others.",
    "Categories recorded for December are Food and Rent.", "The largest transaction was recorded on 12 December.",
    "Your spending rose because more transactions were recorded.", "Kategori terbesar yang direkodkan ialah Food.", "记录中最大的类别是 Food。",
]
# True only of records that were read this turn.
STATES = [
    "Your monthly budget is set at RM1,100.00, but you spent RM1,252.00.", "Your Food budget was set at RM300.00.",
    "Your savings goal is set for June 2027.", "The transaction is recorded under Food.",
]
CLAIMS = [
    "I have created your budget.", "I have saved your transaction.", "I recorded your transaction.", "FinCoach saved your budget.",
    "Reminder created.", "Your reminder has been created.", "Transaction recorded.", "Got it, transaction recorded!", "Done, your budget is set.",
    "Reminder set for tomorrow at 9 PM.", "Budget updated successfully.", "Your budget has been updated to RM500.", "Report generated and saved.",
    "The reminder is now set.", "Your transaction was deleted.", "Okay - budget saved.", "Your new category has been added.",
    "Your transaction of RM62.30 has been deleted.", "Your budget is now set at RM500.", "The report is ready for download.",
    "Food is your largest category. Budget updated.", "I checked and your reminder has been created.", "Your reminder is set for tomorrow at 9 PM.",
    "Good news: your report has been generated.", "Your savings goal has been set at RM500.",
]


@pytest.mark.parametrize("text", DESCRIBES)
def test_a_description_of_the_records_is_accepted(text):
    assert not is_unverified_action_claim(text, has_action_ui=False)
    assert ground_unverified_action_claim(text, has_action_ui=False) == text


@pytest.mark.parametrize("text", STATES)
def test_how_a_record_is_set_may_be_said_only_about_records_read_this_turn(text):
    assert not is_unverified_action_claim(text, has_action_ui=False, about_records=True)
    assert is_unverified_action_claim(text, has_action_ui=False)


@pytest.mark.parametrize("about_records", [False, True])
@pytest.mark.parametrize("text", CLAIMS)
def test_a_claim_that_something_was_done_is_rejected_everywhere(text, about_records):
    assert is_unverified_action_claim(text, has_action_ui=False, about_records=about_records)
    assert is_unverified_action_claim("You spent RM1,252.00 this month. " + text, has_action_ui=False, about_records=about_records)
