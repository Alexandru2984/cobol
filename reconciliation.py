"""Statement checks and explicit balance adjustments, outside income/expense rows."""
from datetime import datetime
import hashlib
import json
import os
import re
import time
from zoneinfo import ZoneInfo

from flask import abort, current_app, redirect, request
from itsdangerous import BadSignature, URLSafeTimedSerializer

from finance import FinanceError, day_value, find_account, money, mutate, owner, text_value


class StalePreview(FinanceError):
    pass


class ConfirmationRequired(FinanceError):
    pass


def today():
    return datetime.now(ZoneInfo(os.environ.get("LEDGER_TIMEZONE", "Europe/Bucharest"))).date().isoformat()


def closing_balance(db, account, day):
    return closing_balances(db,account,[day])[day]


def closing_balances(db,account,days):
    targets = sorted(set(days))
    if not targets:
        return {}
    bounds = (account["id"],targets[-1])
    events = iter(db.execute("""WITH movements(day,cents) AS (
        SELECT day,amount_cents FROM ledger WHERE account_id=? AND day<=?
        UNION ALL SELECT day,amount_cents FROM transfers WHERE destination_id=? AND day<=? AND voided=0
        UNION ALL SELECT day,-amount_cents FROM transfers WHERE source_id=? AND day<=? AND voided=0
        UNION ALL SELECT day,delta_cents FROM reconciliations WHERE account_id=? AND day<=? AND applied=1 AND voided=0
        ) SELECT day,sum(cents) FROM movements GROUP BY day ORDER BY day""", bounds*4))
    event = next(events,None)
    total, result = account["opening_cents"], {}
    for day in targets:
        while event is not None and event[0]<=day:
            total += event[1]
            event = next(events,None)
        result[day] = total
    return result


def preview(db, key, day, statement_balance, note):
    account = find_account(db, key)
    book = closing_balance(db, account, day)
    later = db.execute("SELECT count(*) FROM reconciliations WHERE account_id=? AND day>? AND applied=1 AND voided=0", (key,day)).fetchone()[0]
    state = {"book": book, "current": account["balance"], "reserved": account["reserved"],
             "opening": account["opening_cents"], "active": account["active"],
             "name": account["name"], "kind": account["kind"], "later_adjustments": later}
    fingerprint = hashlib.sha256(json.dumps(state, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    delta = statement_balance-book
    after = account["balance"]+delta
    return {"account": account, "day": day, "statement_balance": statement_balance,
            "book_balance": book, "delta": delta, "after": after, "note": note,
            "needs_acknowledgement": after<0 or account["reserved"]>max(0,after),
            "state_hash": fingerprint, "later_adjustments": later,
            "can_adjust": 0<abs(delta)<=999999999 and bool(account["active"]) and not later}


def serializer():
    return URLSafeTimedSerializer(current_app.config["SECRET_KEY"], salt="ledger-reconciliation-preview-v1")


def sign_preview(session, data):
    return serializer().dumps({"owner": owner(session), "account": data["account"]["id"],
        "day": data["day"], "balance": data["statement_balance"], "note": data["note"],
        "state_hash": data["state_hash"]})


def load_preview(session, key, token):
    try:
        data = serializer().loads(token, max_age=900)
        if (not isinstance(data, dict) or data.get("owner") != owner(session)
                or data.get("account") != key or not isinstance(data.get("balance"), int)
                or isinstance(data["balance"], bool) or abs(data["balance"])>999999999
                or not isinstance(data.get("state_hash"), str)
                or not re.fullmatch(r"[0-9a-f]{64}", data["state_hash"])):
            raise BadSignature("Invalid reconciliation binding")
        day_value(data.get("day", ""))
        text_value(data.get("note", ""), 60)
        if data["day"]>today():
            raise BadSignature("Invalid statement day")
        return data
    except BadSignature as exc:
        raise FinanceError("Previzualizarea a expirat sau este invalida. Compara din nou soldurile.", 403) from exc


def register_routes(bp, access, page):
    def render_preview(session, data, message=""):
        return page(session, "reconcile.html", active="accounts", stage="preview", data=data,
                    preview_token=sign_preview(session, data), message=message)

    @bp.get("/accounts/<int:key>/reconcile")
    def reconcile_overview(key):
        from security import parse_fields
        query = parse_fields(request.query_string, {"page": 5, "record": 6, "notice": 8})
        if query.get("record") and not re.fullmatch(r"[0-9]{1,6}", query["record"]):
            abort(400)
        with access() as (session, _, db):
            account = find_account(db, key)
            total = db.execute("SELECT count(*) FROM reconciliations WHERE account_id=?", (key,)).fetchone()[0]
            pages = max(1,(total+19)//20)
            selected_page = min(max(1,int(query.get("page") or 1)),pages)
            rows = [dict(row) for row in db.execute("SELECT * FROM reconciliations WHERE account_id=? ORDER BY id DESC LIMIT 20 OFFSET ?", (key,(selected_page-1)*20))]
            balances = closing_balances(db,account,[row["day"] for row in rows]+[today()])
            newest = db.execute("SELECT id FROM reconciliations WHERE account_id=? AND applied=1 AND voided=0 ORDER BY day DESC,id DESC LIMIT 1", (key,)).fetchone()
            for row in rows:
                after_void = account["balance"]-(row["delta_cents"] if row["applied"] else 0)
                row["needs_acknowledgement"] = bool(row["applied"]) and (after_void<0 or account["reserved"]>max(0,after_void))
                row["created_label"] = datetime.fromtimestamp(row["created_at"],ZoneInfo(os.environ.get("LEDGER_TIMEZONE", "Europe/Bucharest"))).strftime("%Y-%m-%d %H:%M")
                row["current_book"] = balances[row["day"]]
                row["matches_now"] = row["current_book"] == row["statement_balance_cents"]
                row["can_void"] = not row["applied"] or (newest is not None and newest[0]==row["id"])
            receipt = None
            if query.get("record"):
                receipt = db.execute("SELECT * FROM reconciliations WHERE id=? AND account_id=?", (int(query["record"]),key)).fetchone()
                if receipt is None:
                    abort(404)
            return page(session, "reconcile.html", active="accounts", stage="overview", account=account,
                        records=rows, selected_page=selected_page, pages=pages, receipt=receipt,
                        today_book=balances[today()], notice=query.get("notice", ""))

    @bp.post("/accounts/<int:key>/reconcile/preview")
    def reconcile_preview(key):
        with access({"day": 10, "balance": 20, "note": 60}) as (session, fields, db):
            find_account(db,key,active=True)
            day = day_value(fields.get("day", ""))
            if day>today():
                raise FinanceError("Data extrasului nu poate fi in viitor.")
            statement = money(fields.get("balance", ""))
            note = text_value(fields.get("note", "").strip() or "Verificare sold", 60)
            return render_preview(session, preview(db,key,day,statement,note))

    @bp.post("/accounts/<int:key>/reconcile/confirm")
    def reconcile_confirm(key):
        with access({"preview": 1800, "mode": 8, "acknowledge": 1}) as (session, fields, db):
            data = load_preview(session,key,fields.get("preview", ""))
            mode = fields.get("mode")
            if mode not in {"check", "adjust"} or fields.get("acknowledge", "") not in {"", "1"}:
                abort(400)
            def action(connection):
                fresh = preview(connection,key,data["day"],data["balance"],data["note"])
                if fresh["state_hash"] != data["state_hash"]:
                    raise StalePreview("Datele contului, soldul sau alocarile s-au schimbat. Verifica noua previzualizare.",409)
                find_account(connection,key,active=True)
                if mode=="adjust":
                    if not fresh["can_adjust"]:
                        raise FinanceError("Diferenta este zero, depaseste limita sau exista ajustari ulterioare. Verifica istoricul.",409)
                    if fresh["needs_acknowledgement"] and fields.get("acknowledge")!="1":
                        raise ConfirmationRequired("Confirma explicit rezultatul negativ sau alocarile fara acoperire.",409)
                key_created = connection.execute("""INSERT INTO reconciliations
                    (account_id,day,statement_balance_cents,book_balance_cents,delta_cents,applied,note,created_by,created_at)
                    VALUES(?,?,?,?,?,?,?,?,?)""", (key,data["day"],data["balance"],fresh["book_balance"],fresh["delta"],
                    int(mode=="adjust"),data["note"],owner(session),int(time.time()))).lastrowid
                return {"object_id": key_created}
            try:
                result = mutate(db,session,f"reconcile:{key}",fields,action)
            except (StalePreview,ConfirmationRequired) as exc:
                db.rollback()
                fresh = preview(db,key,data["day"],data["balance"],data["note"])
                return render_preview(session,fresh,exc.message),409
            return redirect(f"/accounts/{key}/reconcile?notice=saved&record={result['object_id']}",code=303)

    @bp.post("/accounts/<int:key>/reconciliations/<int:record_id>/void")
    def reconciliation_void(key,record_id):
        with access({"acknowledge": 1}) as (session, fields, db):
            if fields.get("acknowledge", "") not in {"", "1"}:
                abort(400)
            def action(connection):
                record = connection.execute("SELECT * FROM reconciliations WHERE id=? AND account_id=?", (record_id,key)).fetchone()
                if record is None:
                    raise FinanceError("Verificarea nu exista in acest cont.",404)
                if not record["voided"]:
                    if record["applied"] and connection.execute("SELECT 1 FROM reconciliations WHERE account_id=? AND applied=1 AND voided=0 AND (day>? OR (day=? AND id>?)) LIMIT 1", (key,record["day"],record["day"],record_id)).fetchone():
                        raise FinanceError("Anuleaza mai intai ajustarile ulterioare, incepand cu cea mai recenta.",409)
                    account = find_account(connection,key,active=bool(record["applied"]))
                    after = account["balance"]-(record["delta_cents"] if record["applied"] else 0)
                    if record["applied"] and (after<0 or account["reserved"]>max(0,after)) and fields.get("acknowledge")!="1":
                        raise FinanceError("Anularea lasa un sold negativ sau alocari fara acoperire. Verifica istoricul si confirma rezultatul.",409)
                    connection.execute("UPDATE reconciliations SET voided=1,voided_at=? WHERE id=?", (int(time.time()),record_id))
                return {"object_id": record_id}
            result = mutate(db,session,f"reconcile-void:{key}:{record_id}",fields,action)
            return redirect(f"/accounts/{key}/reconcile?notice=voided&record={result['object_id']}",code=303)
