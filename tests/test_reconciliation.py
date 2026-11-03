"""Statement comparisons must not disguise adjustments as income or spending."""
from concurrent.futures import ThreadPoolExecutor
import re
import sqlite3

import pytest

from test_ledger import client, workdir, login
from test_finance import Forms, balances, create_account, form_token, submit, transfer
from test_goals import allocation, create_goal
from finance import accounts
from reconciliation import closing_balance
from store import connect


def setup_account(client, opening="100"):
    _, headers = login(client)
    assert create_account(client,headers,opening=opening).status_code==200
    return headers


def compare(client,headers,balance="80",day="2026-11-01",key=2,note="Extras test"):
    return client.post(f"/accounts/{key}/reconcile/preview",headers=headers,data={"day":day,"balance":balance,"note":note})


def confirmation(page,key=2,mode="adjust",acknowledge=False):
    parser = Forms();parser.feed(page.get_data(as_text=True))
    form = parser.forms[f"/accounts/{key}/reconcile/confirm"]
    fields = {name:form[name] for name in ("nonce","preview")}
    fields["mode"] = mode
    if acknowledge:
        fields["acknowledge"]="1"
    return fields


def confirm(client,headers,fields,key=2,**kwargs):
    return client.post(f"/accounts/{key}/reconcile/confirm",headers=headers,data=fields,**kwargs)


def count(workdir):
    with connect(workdir) as db:
        return db.execute("SELECT count(*) FROM reconciliations").fetchone()[0]


def void(client,headers,record=1,key=2,nonce=None,acknowledge=False):
    return submit(client,headers,f"/accounts/{key}/reconciliations/{record}/void",
        {"acknowledge":"1"} if acknowledge else {},nonce=nonce,page=f"/accounts/{key}/reconcile")


def test_preview_is_read_only_and_check_only_preserves_balance(client,workdir):
    headers = setup_account(client)
    response = compare(client,headers)
    assert response.status_code==200 and b"-20.00" in response.data
    assert count(workdir)==0 and balances(workdir)=={1:0,2:10000}
    response = confirm(client,headers,confirmation(response,mode="check"))
    assert response.status_code==200 and b"Soldul nu a fost modificat" in response.data
    assert balances(workdir)=={1:0,2:10000}
    with connect(workdir) as db:
        assert db.execute("SELECT book_balance_cents,statement_balance_cents,delta_cents,applied FROM reconciliations").fetchone()==(10000,8000,-2000,0)


def test_adjustment_changes_account_but_not_reports_or_real_transactions(client,workdir):
    headers = setup_account(client)
    original = client.get("/?export=csv",headers=headers).data
    response = confirm(client,headers,confirmation(compare(client,headers)))
    assert response.status_code==200 and b"Ajustare aplicata o singura data" in response.data
    assert balances(workdir)=={1:0,2:8000}
    assert client.get("/?export=csv",headers=headers).data==original
    assert b"80.00" in client.get("/accounts",headers=headers).data
    with connect(workdir) as db:
        assert db.execute("SELECT count(*) FROM ledger").fetchone()[0]==0
        assert db.execute("SELECT count(*) FROM transfers").fetchone()[0]==0


def test_matching_statement_records_confirmation_without_adjustment(client,workdir):
    headers = setup_account(client)
    response = compare(client,headers,balance="100")
    assert b"Confirma soldul" in response.data and b'value="adjust"' not in response.data
    assert confirm(client,headers,confirmation(response,mode="check")).status_code==200
    assert balances(workdir)[2]==10000
    with connect(workdir) as db:
        assert db.execute("SELECT delta_cents,applied FROM reconciliations").fetchone()==(0,0)


def test_historical_comparison_excludes_later_transactions_and_transfers(client,workdir):
    headers = setup_account(client)
    for day,amount in [("2026-01-10","30"),("9999-12-31","100")]:
        client.post("/",headers=headers,data={"cmd":"add","date":day,"cat":"Venituri","desc":"Real income","amount":amount,"account":"2"})
    transfer(client,headers,source="2",destination="1",amount="10",date="2026-02-01")
    assert balances(workdir)[2]==22000
    page = compare(client,headers,balance="125",day="2026-01-31")
    assert b"130.00" in page.data and b"215.00" in page.data
    assert confirm(client,headers,confirmation(page)).status_code==200
    assert balances(workdir)[2]==21500
    with connect(workdir) as db:
        account = next(a for a in accounts(db) if a["id"]==2)
        assert closing_balance(db,account,"2026-01-31")==12500
        assert db.execute("SELECT sum(amount_cents) FROM ledger").fetchone()[0]==13000


def test_stale_preview_recomputes_difference_and_requires_new_confirmation(client,workdir):
    headers = setup_account(client)
    old = confirmation(compare(client,headers))
    client.post("/",headers=headers,data={"cmd":"add","date":"2026-11-01","cat":"Hobby","desc":"New expense","amount":"-10","account":"2"})
    response = confirm(client,headers,old)
    assert response.status_code==409 and b"noua previzualizare" in response.data
    assert count(workdir)==0 and balances(workdir)[2]==9000
    assert b"-10.00" in response.data
    assert confirm(client,headers,confirmation(response)).status_code==200
    assert balances(workdir)[2]==8000


def test_goal_changes_invalidate_preview_and_require_acknowledgement(client,workdir):
    headers = setup_account(client)
    old = confirmation(compare(client,headers,balance="50"))
    create_goal(client,headers,target="100")
    allocation(client,headers,amount="75")
    response = confirm(client,headers,old)
    assert response.status_code==409 and b'name="acknowledge"' in response.data
    unacknowledged = confirmation(response)
    response = confirm(client,headers,unacknowledged)
    assert response.status_code==409 and count(workdir)==0
    assert confirm(client,headers,confirmation(response,acknowledge=True)).status_code==200
    with connect(workdir) as db:
        account = next(a for a in accounts(db) if a["id"]==2)
        assert (account["balance"],account["reserved"],account["available"])==(5000,7500,0)
    assert b"alocarile depasesc soldul" in client.get("/goals",headers=headers).data


def test_parallel_retries_apply_once_and_old_confirmation_after_void_does_not_restore_adjustment(client,workdir):
    import app
    headers = setup_account(client)
    fields = confirmation(compare(client,headers))
    def send(_):
        with app.app.test_client(use_cookies=False) as isolated:
            return confirm(isolated,headers,fields).status_code
    with ThreadPoolExecutor(max_workers=3) as pool:
        assert list(pool.map(send,range(3)))==[200]*3
    assert count(workdir)==1 and balances(workdir)[2]==8000
    assert void(client,headers).status_code==200
    assert balances(workdir)[2]==10000
    assert confirm(client,headers,fields).status_code==200
    assert count(workdir)==1 and balances(workdir)[2]==10000


def test_used_confirmation_cannot_be_changed_from_check_to_adjust(client,workdir):
    headers = setup_account(client)
    fields = confirmation(compare(client,headers),mode="check")
    confirm(client,headers,fields)
    assert confirm(client,headers,{**fields,"mode":"adjust"}).status_code==409
    assert balances(workdir)[2]==10000 and count(workdir)==1


@pytest.mark.parametrize("balance,day",[("1e2","2026-11-01"),("1.001","2026-11-01"),("10000000","2026-11-01"),("nan","2026-11-01"),("50","2027-02-29"),("50","9999-01-01")])
def test_invalid_comparisons_create_nothing(client,workdir,balance,day):
    headers = setup_account(client)
    assert compare(client,headers,balance=balance,day=day).status_code==400
    assert count(workdir)==0 and balances(workdir)[2]==10000


def test_reconciliation_requires_auth_csrf_session_scope_and_untampered_preview(client,workdir):
    assert client.get("/accounts/1/reconcile").status_code==302
    headers = setup_account(client)
    fields = confirmation(compare(client,headers))
    _, other = login(client)
    assert confirm(client,other,fields).status_code==403
    assert confirm(client,headers,fields,key=1).status_code==403
    assert confirm(client,headers,{**fields,"preview":fields["preview"]+"x"}).status_code==403
    assert confirm(client,headers,fields,csrf=False).status_code==403
    assert confirm(client,{**headers,"Origin":"https://evil.example"},fields).status_code==403
    assert count(workdir)==0
    response = client.get("/accounts/2/reconcile",headers=headers)
    assert response.headers["X-Robots-Tag"]=="noindex, nofollow" and "no-store" in response.headers["Cache-Control"]
    assert client.get("/accounts/2/reconcile?record=bad",headers=headers).status_code==400


def test_reconciliation_snapshot_expires(client,workdir,monkeypatch):
    headers = setup_account(client)
    fields = confirmation(compare(client,headers))
    import itsdangerous.timed
    original = itsdangerous.timed.time.time
    monkeypatch.setattr(itsdangerous.timed.time,"time",lambda:original()+901)
    assert confirm(client,headers,fields).status_code==403
    assert count(workdir)==0


def test_sql_failure_rolls_back_adjustment_receipt_and_event(client,workdir):
    headers = setup_account(client)
    fields = confirmation(compare(client,headers))
    with connect(workdir) as db:
        db.execute("CREATE TRIGGER fail_reconcile_event BEFORE INSERT ON finance_events BEGIN SELECT RAISE(ABORT,'failure'); END")
    assert confirm(client,headers,fields).status_code==503
    assert count(workdir)==0 and balances(workdir)[2]==10000
    with connect(workdir) as db:
        db.execute("DROP TRIGGER fail_reconcile_event")
    assert confirm(client,headers,fields).status_code==200
    assert count(workdir)==1 and balances(workdir)[2]==8000


def test_history_is_immutable_and_flags_backdated_edits(client,workdir):
    headers = setup_account(client)
    confirm(client,headers,confirmation(compare(client,headers)))
    with connect(workdir) as db:
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("UPDATE reconciliations SET note='rewritten'")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("DELETE FROM reconciliations")
    client.post("/",headers=headers,data={"cmd":"add","date":"2026-11-01","cat":"Hobby","desc":"Backdated expense","amount":"-1","account":"2"})
    response = client.get("/accounts/2/reconcile",headers=headers)
    assert b"De reverificat" in response.data and b"79.00" in response.data


def test_later_adjustments_are_preserved_until_voided_in_reverse_order(client,workdir):
    headers = setup_account(client)
    confirm(client,headers,confirmation(compare(client,headers,balance="110",day="2026-01-31")))
    first_void_nonce = form_token(client,headers,"/accounts/2/reconciliations/1/void","/accounts/2/reconcile")
    confirm(client,headers,confirmation(compare(client,headers,balance="120",day="2026-02-28")))
    historical = compare(client,headers,balance="105",day="2026-01-15")
    assert b'value="adjust"' not in historical.data
    assert confirm(client,headers,confirmation(historical)).status_code==409
    assert void(client,headers,record=1,nonce=first_void_nonce).status_code==409
    assert balances(workdir)[2]==12000
    assert void(client,headers,record=2).status_code==200
    assert void(client,headers,record=1,nonce=first_void_nonce).status_code==200
    assert balances(workdir)[2]==10000


def test_void_requires_confirmation_when_adjustment_money_has_been_spent(client,workdir):
    headers = setup_account(client,opening="0")
    confirm(client,headers,confirmation(compare(client,headers,balance="100")))
    client.post("/",headers=headers,data={"cmd":"add","date":"2026-11-01","cat":"Hobby","desc":"Actual spending","amount":"-75","account":"2"})
    assert void(client,headers).status_code==409
    assert balances(workdir)[2]==2500
    assert void(client,headers,acknowledge=True).status_code==200
    assert balances(workdir)[2]==-7500


def test_unicode_notes_are_escaped_and_missing_accounts_are_rejected(client,workdir):
    headers = setup_account(client)
    response = compare(client,headers,balance="80,25",note='<img src=x onerror="x">')
    assert response.status_code==200 and b"&lt;img" in response.data and b'<img src=x' not in response.data
    assert confirm(client,headers,confirmation(response)).status_code==200
    assert balances(workdir)[2]==8025
    assert compare(client,headers,key=999999).status_code==404


def test_archived_account_has_readable_history_but_no_new_adjustments(client,workdir):
    headers = setup_account(client)
    fields = confirmation(compare(client,headers))
    submit(client,headers,"/accounts/2/status",{"active":"0"})
    response = confirm(client,headers,fields)
    assert response.status_code==409 and b"Contul este arhivat" in response.data
    assert count(workdir)==0 and balances(workdir)[2]==10000
