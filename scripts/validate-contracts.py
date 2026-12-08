#!/usr/bin/env python3
"""Contract, Schema, Dual-Window Fairness Math, SQLite Auth/Index, SVG, YAML, and Link Validator for agy-fairshare (v2)."""

import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
import xml.etree.ElementTree as ET


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def matches_json_type(val, expected_type):
    if isinstance(expected_type, list):
        return any(matches_json_type(val, t) for t in expected_type)
    if expected_type == "null":
        return val is None
    if expected_type == "boolean":
        return isinstance(val, bool)
    if expected_type == "integer":
        return isinstance(val, int) and not isinstance(val, bool)
    if expected_type == "number":
        return isinstance(val, (int, float)) and not isinstance(val, bool)
    if expected_type == "string":
        return isinstance(val, str)
    if expected_type == "array":
        return isinstance(val, list)
    if expected_type == "object":
        return isinstance(val, dict)
    return True


def check_json_contract(schema_obj, data_obj, ctx, root_schema=None):
    if root_schema is None:
        root_schema = schema_obj
    if "$ref" in schema_obj:
        ref = schema_obj["$ref"]
        if ref.startswith("#/$defs/"):
            def_name = ref.split("/", 2)[-1]
            schema_obj = root_schema["$defs"][def_name]

    expected_type = schema_obj.get("type")
    if expected_type is not None:
        assert matches_json_type(data_obj, expected_type), (
            f"{ctx}: expected type {expected_type!r}, got {type(data_obj).__name__} ({data_obj!r})"
        )

    if data_obj is None:
        return

    if "const" in schema_obj:
        assert data_obj == schema_obj["const"], f"{ctx}: expected const {schema_obj['const']!r}, got {data_obj!r}"
    if "enum" in schema_obj:
        assert data_obj in schema_obj["enum"], f"{ctx}: {data_obj!r} not in enum {schema_obj['enum']}"

    if isinstance(data_obj, str):
        if "pattern" in schema_obj:
            assert re.match(schema_obj["pattern"], data_obj), f"{ctx}: {data_obj!r} failed regex {schema_obj['pattern']}"
        if "minLength" in schema_obj:
            assert len(data_obj) >= schema_obj["minLength"], f"{ctx}: len {len(data_obj)} < minLength {schema_obj['minLength']}"
        if "maxLength" in schema_obj:
            assert len(data_obj) <= schema_obj["maxLength"], f"{ctx}: len {len(data_obj)} > maxLength {schema_obj['maxLength']}"

    if isinstance(data_obj, (int, float)) and not isinstance(data_obj, bool):
        if "minimum" in schema_obj:
            assert data_obj >= schema_obj["minimum"], f"{ctx}: {data_obj} < minimum {schema_obj['minimum']}"
        if "exclusiveMinimum" in schema_obj:
            assert data_obj > schema_obj["exclusiveMinimum"], f"{ctx}: {data_obj} <= exclusiveMinimum {schema_obj['exclusiveMinimum']}"
        if "maximum" in schema_obj:
            assert data_obj <= schema_obj["maximum"], f"{ctx}: {data_obj} > maximum {schema_obj['maximum']}"

    if isinstance(data_obj, dict):
        if "minProperties" in schema_obj:
            assert len(data_obj) >= schema_obj["minProperties"], f"{ctx}: {len(data_obj)} < minProperties"
        for req in schema_obj.get("required", []):
            assert req in data_obj, f"{ctx}: missing required key {req}"
        props = schema_obj.get("properties", {})
        add_prop = schema_obj.get("additionalProperties", True)
        if add_prop is False:
            extra = set(data_obj.keys()) - set(props.keys())
            assert not extra, f"{ctx}: unexpected extra keys {extra}"
        for k, v in data_obj.items():
            if k in props:
                check_json_contract(props[k], v, f"{ctx}.{k}", root_schema)
            elif isinstance(add_prop, dict):
                check_json_contract(add_prop, v, f"{ctx}.{k}", root_schema)
    elif isinstance(data_obj, list):
        if "minItems" in schema_obj:
            assert len(data_obj) >= schema_obj["minItems"], f"{ctx}: len {len(data_obj)} < minItems"
        if "maxItems" in schema_obj:
            assert len(data_obj) <= schema_obj["maxItems"], f"{ctx}: len {len(data_obj)} > maxItems"
        item_schema = schema_obj.get("items")
        if item_schema:
            for idx, item in enumerate(data_obj):
                check_json_contract(item_schema, item, f"{ctx}[{idx}]", root_schema)


def water_fill_remaining(weights, spent, max_add, pool_rem):
    """Exact closed-form ADR-0007 v2 Weighted Water-Filling over <= 6 members."""
    eligible = [m for m, w in weights.items() if w > 0 and max_add.get(m, 0.0) > 0]
    alloc = {m: 0.0 for m in weights}
    if not eligible or pool_rem <= 1e-12:
        return alloc

    w_sum = sum(weights[m] for m in eligible)
    w_hat = {m: weights[m] / w_sum for m in eligible}
    target = min(pool_rem, sum(max_add[m] for m in eligible))
    if target <= 1e-12:
        return alloc

    def eval_sum(lam):
        return sum(min(max_add[m], max(0.0, lam * w_hat[m] - spent[m])) for m in eligible)

    pts = sorted(
        {0.0}
        | {spent[m] / w_hat[m] for m in eligible}
        | {(spent[m] + max_add[m]) / w_hat[m] for m in eligible}
    )
    lam = pts[-1]
    for k in range(len(pts) - 1):
        lo, hi = pts[k], pts[k + 1]
        if hi - lo <= 1e-15:
            continue
        s_lo = eval_sum(lo)
        s_hi = eval_sum(hi)
        if s_hi >= target - 1e-12:
            lam = lo if s_hi <= s_lo + 1e-15 else lo + (target - s_lo) / (s_hi - s_lo) * (hi - lo)
            break

    for m in eligible:
        alloc[m] = min(max_add[m], max(0.0, lam * w_hat[m] - spent[m]))
    return alloc


def compute_physical_remaining(cap_usd, total_spent_all, official_rem_pct, spent_after_obs=0.0):
    """ADR-0007 §3.1: physical remaining B_w = min(B_log, B_off) so stale snapshots never over-report."""
    b_log = max(0.0, cap_usd - total_spent_all)
    if official_rem_pct is None:
        return b_log, None
    b_off = max(0.0, (official_rem_pct / 100.0) * cap_usd - max(0.0, spent_after_obs))
    logged_pct = min(100.0, (total_spent_all / cap_usd) * 100.0)
    unexplained = max(0.0, (100.0 - official_rem_pct) - logged_pct)
    return min(b_log, b_off), unexplained


def eval_personal_alert_status(member_active_weight, spent, fair_cap, tail_open, warn_pct=80.0, near_pct=95.0):
    """ADR-0007 §4: strictly orthogonal to pool_squeezed; exact half-open intervals."""
    if not member_active_weight or fair_cap <= 0:
        return None, "N_A"
    progress = (spent / fair_cap) * 100.0
    if tail_open:
        return progress, "OK"
    if progress >= 100.0:
        return progress, "OVER_100"
    if progress >= near_pct:
        return progress, "WARN_95"
    if progress >= warn_pct:
        return progress, "WARN_80"
    return progress, "OK"


def dual_window_allocate(
    member_meta,
    spent_7d,
    spent_5h,
    cap_7d,
    cap_5h,
    official_rem_7d_pct=None,
    official_rem_5h_pct=None,
    spent_after_7d_obs=0.0,
    spent_after_5h_obs=0.0,
    tail_7d=False,
    tail_5h=False,
):
    """Reference implementation of ADR-0007 v2 dual-window fairness with member status & physical caps."""
    b7, unexp7 = compute_physical_remaining(cap_7d, sum(spent_7d.values()), official_rem_7d_pct, spent_after_7d_obs)
    b5, unexp5 = compute_physical_remaining(cap_5h, sum(spent_5h.values()), official_rem_5h_pct, spent_after_5h_obs)

    active_weights = {
        m: (meta["weight"] if meta["status"] == "active" and meta["weight"] > 0 else 0.0)
        for m, meta in member_meta.items()
    }
    w_sum = sum(active_weights.values())
    w_hat_7d = {m: (active_weights[m] / w_sum if w_sum > 0 else 0.0) for m in member_meta}

    # Step 1: 7d remaining W_i (strictly conserved sum(W_i) <= B_7d even during tail borrow!)
    if tail_7d:
        m7 = {m: (b7 if w_hat_7d[m] > 0 else 0.0) for m in member_meta}
        w_rem = water_fill_remaining(w_hat_7d, spent_7d, m7, b7)
        shared_borrow_7d = b7
    else:
        m7 = {m: max(0.0, w_hat_7d[m] * cap_7d - spent_7d[m]) for m in member_meta}
        w_rem = water_fill_remaining(w_hat_7d, spent_7d, m7, b7)
        shared_borrow_7d = 0.0

    # Step 2: 5h remaining A_i strictly bounded by W_i & B_5h_eff (sum(A_i) <= B_5h_eff even during tail borrow!)
    b5_eff = max(0.0, min(b5, b7))
    e5_weights = {m: (w_hat_7d[m] if w_rem[m] > 1e-12 else 0.0) for m in member_meta}
    e5_sum = sum(e5_weights.values())
    w_hat_5h = {m: (e5_weights[m] / e5_sum if e5_sum > 0 else 0.0) for m in member_meta}

    if tail_5h:
        m5 = {m: min(b5_eff, w_rem[m]) for m in member_meta}
        a_rem = water_fill_remaining(w_hat_5h, spent_5h, m5, b5_eff)
        shared_borrow_5h = min(b5_eff, sum(w_rem[m] for m in member_meta if w_hat_7d[m] > 0))
    else:
        m5 = {m: min(max(0.0, w_hat_5h[m] * cap_5h - spent_5h[m]), w_rem[m]) for m in member_meta}
        a_rem = water_fill_remaining(w_hat_5h, spent_5h, m5, b5_eff)
        shared_borrow_5h = 0.0

    # Step 3: Orthogonal status & remaining_reason
    status_7d, status_5h, reason_7d, reason_5h = {}, {}, {}, {}
    for m in member_meta:
        is_elig = w_hat_7d[m] > 0
        p7, st7 = eval_personal_alert_status(is_elig, spent_7d[m], w_hat_7d[m] * cap_7d, tail_7d)
        p5, st5 = eval_personal_alert_status(is_elig, spent_5h[m], w_hat_7d[m] * cap_5h, tail_5h)
        status_7d[m], status_5h[m] = st7, st5
        if not is_elig:
            reason_7d[m] = reason_5h[m] = "paused_or_zero_weight"
        else:
            if tail_7d:
                reason_7d[m] = "tail_borrow"
            elif w_rem[m] <= 1e-9:
                reason_7d[m] = "personal_7d_exhausted" if p7 >= 100.0 else "pool_squeezed"
            else:
                reason_7d[m] = "normal"

            if tail_5h and w_rem[m] > 1e-9:
                reason_5h[m] = "tail_borrow"
            elif w_rem[m] <= 1e-9:
                reason_5h[m] = "personal_7d_exhausted" if p7 >= 100.0 else "pool_squeezed"
            elif a_rem[m] <= 1e-9:
                reason_5h[m] = "pool_squeezed" if p5 < 100.0 else "normal"
            else:
                reason_5h[m] = "normal"

    return {
        "w_rem": w_rem,
        "a_rem": a_rem,
        "shared_borrow_7d": shared_borrow_7d,
        "shared_borrow_5h": shared_borrow_5h,
        "unexp7": unexp7,
        "unexp5": unexp5,
        "status_7d": status_7d,
        "status_5h": status_5h,
        "reason_7d": reason_7d,
        "reason_5h": reason_5h,
    }


def verify_dual_window_invariants(sample_state):
    """Verify P0/P1 edge cases, exact positive unequal-weight results, and grid invariants."""
    eq3 = {
        "alice": {"status": "active", "weight": 1 / 3},
        "bob": {"status": "active", "weight": 1 / 3},
        "carol": {"status": "active", "weight": 1 / 3},
    }

    # 1. Exact agreement with local-state-cache.sample.json
    g5 = sample_state["pools"]["gemini"]["w5h"]
    g7 = sample_state["pools"]["gemini"]["w7d"]
    res1 = dual_window_allocate(
        eq3,
        spent_7d={"alice": g7["user_quota_usd"], "bob": 70.0, "carol": 42.0},
        spent_5h={"alice": g5["user_quota_usd"], "bob": 12.0, "carol": 0.0},
        cap_7d=g7["cap_usd"],
        cap_5h=g5["cap_usd"],
        official_rem_7d_pct=g7["official_remaining_pct"],
        official_rem_5h_pct=g5["official_remaining_pct"],
    )
    assert abs(res1["w_rem"]["alice"] - g7["user_remaining_quota_usd"]) < 1e-6
    assert abs(res1["a_rem"]["alice"] - g5["user_remaining_quota_usd"]) < 1e-6
    assert abs(res1["unexp7"] - g7["unexplained_pct"]) < 1e-6
    assert abs(res1["unexp5"] - g5["unexplained_pct"]) < 1e-6
    assert res1["status_5h"]["alice"] == g5["status"] == "WARN_80"
    assert res1["status_7d"]["alice"] == g7["status"] == "OK"

    # 2. P0-1: Stale official 100% snapshot after removed member spent $60 of $100 MUST cap remaining at $40
    res_stale = dual_window_allocate(
        {
            "a": {"status": "removed", "weight": 0.5},  # positive raw weight but removed!
            "b": {"status": "active", "weight": 0.5},
            "c": {"status": "active", "weight": 0.5},
        },
        spent_7d={"a": 60.0, "b": 0.0, "c": 0.0},
        spent_5h={"a": 60.0, "b": 0.0, "c": 0.0},
        cap_7d=100.0,
        cap_5h=100.0,
        official_rem_7d_pct=100.0,  # stale snapshot!
        official_rem_5h_pct=100.0,
    )
    assert res_stale["w_rem"]["a"] == 0.0 and res_stale["status_7d"]["a"] == "N_A"
    assert abs(res_stale["w_rem"]["b"] - 20.0) < 1e-6 and abs(res_stale["w_rem"]["c"] - 20.0) < 1e-6
    assert abs(sum(res_stale["w_rem"].values()) - 40.0) < 1e-6

    # 3. P0-2: Squeezed member (40% spent, pool only has $10 left) MUST NOT be labeled OVER_100
    res_sq = dual_window_allocate(
        {"a": {"status": "active", "weight": 0.5}, "b": {"status": "active", "weight": 0.5}},
        spent_7d={"a": 20.0, "b": 0.0},
        spent_5h={"a": 20.0, "b": 0.0},
        cap_7d=100.0,
        cap_5h=100.0,
        official_rem_7d_pct=10.0,  # only $10 physically left
        official_rem_5h_pct=10.0,
    )
    assert res_sq["w_rem"]["a"] == 0.0 and res_sq["a_rem"]["a"] == 0.0
    assert abs(res_sq["w_rem"]["b"] - 10.0) < 1e-6
    assert res_sq["status_7d"]["a"] == "OK" and res_sq["status_5h"]["a"] == "OK"
    assert res_sq["reason_7d"]["a"] == "pool_squeezed" and res_sq["reason_5h"]["a"] == "pool_squeezed"

    # 4. P0-1: Official 0% returns $0 across all 4 tail combinations; null official falls back to ledger with unexp=None
    for t7 in (False, True):
        for t5 in (False, True):
            r0 = dual_window_allocate(
                eq3,
                spent_7d={"alice": 10.0, "bob": 10.0, "carol": 10.0},
                spent_5h={"alice": 5.0, "bob": 5.0, "carol": 5.0},
                cap_7d=300.0,
                cap_5h=100.0,
                official_rem_7d_pct=0.0,
                official_rem_5h_pct=0.0,
                tail_7d=t7,
                tail_5h=t5,
            )
            assert sum(r0["w_rem"].values()) == 0.0 and sum(r0["a_rem"].values()) == 0.0
    r_null = dual_window_allocate(
        eq3,
        spent_7d={"alice": 30.0, "bob": 0.0, "carol": 0.0},
        spent_5h={"alice": 10.0, "bob": 0.0, "carol": 0.0},
        cap_7d=300.0,
        cap_5h=90.0,
        official_rem_7d_pct=None,
        official_rem_5h_pct=None,
    )
    assert r_null["unexp7"] is None and r_null["unexp5"] is None
    assert abs(r_null["w_rem"]["alice"] - 70.0) < 1e-6 and abs(r_null["a_rem"]["alice"] - 20.0) < 1e-6

    # 5. P1-1: 7d-exhausted Alice ($0 in 5h) -> Bob & Carol renormalized 50/50 get $75 each of $150 5h pool
    res_ex = dual_window_allocate(
        eq3,
        spent_7d={"alice": 220.0, "bob": 50.0, "carol": 30.0},
        spent_5h={"alice": 0.0, "bob": 0.0, "carol": 0.0},
        cap_7d=600.0,
        cap_5h=150.0,
        official_rem_7d_pct=50.0,
        official_rem_5h_pct=100.0,
    )
    assert res_ex["w_rem"]["alice"] == 0.0 and res_ex["a_rem"]["alice"] == 0.0
    assert abs(res_ex["a_rem"]["bob"] - 75.0) < 1e-6 and abs(res_ex["a_rem"]["carol"] - 75.0) < 1e-6

    # 6. P1-1: Exact positive expected result for unequal weights 60/40 under constrained remaining pool ($50)
    res_6040 = dual_window_allocate(
        {"a": {"status": "active", "weight": 0.6}, "b": {"status": "active", "weight": 0.4}},
        spent_7d={"a": 30.0, "b": 10.0},
        spent_5h={"a": 30.0, "b": 10.0},
        cap_7d=100.0,
        cap_5h=100.0,
        official_rem_7d_pct=50.0,  # total x+a = 30+10+50 = 90 -> lambda=90 -> a gets 54-30=24, b gets 36-10=26
        official_rem_5h_pct=50.0,
    )
    assert abs(res_6040["w_rem"]["a"] - 24.0) < 1e-6 and abs(res_6040["w_rem"]["b"] - 26.0) < 1e-6
    assert abs(res_6040["a_rem"]["a"] - 24.0) < 1e-6 and abs(res_6040["a_rem"]["b"] - 26.0) < 1e-6

    # 7. P1-1: Pre-deduct rebound 90% -> 92% changes remaining allowance cleanly, personal status stays unchanged
    r_90 = dual_window_allocate(eq3, {"alice": 30.0, "bob": 0.0, "carol": 0.0}, {"alice": 15.0, "bob": 0.0, "carol": 0.0}, 300.0, 150.0, 90.0, 90.0)
    r_92 = dual_window_allocate(eq3, {"alice": 30.0, "bob": 0.0, "carol": 0.0}, {"alice": 15.0, "bob": 0.0, "carol": 0.0}, 300.0, 150.0, 92.0, 92.0)
    assert r_90["status_7d"]["alice"] == r_92["status_7d"]["alice"] == "OK"
    assert r_92["a_rem"]["alice"] >= r_90["a_rem"]["alice"] - 1e-9

    # 8. Half-open boundary precision check (94.95% -> WARN_80, 95.0% -> WARN_95, 99.95% -> WARN_95, 100.0% -> OVER_100)
    assert eval_personal_alert_status(True, 94.95, 100.0, False)[1] == "WARN_80"
    assert eval_personal_alert_status(True, 95.0, 100.0, False)[1] == "WARN_95"
    assert eval_personal_alert_status(True, 99.95, 100.0, False)[1] == "WARN_95"
    assert eval_personal_alert_status(True, 100.0, 100.0, False)[1] == "OVER_100"

    # 8b. P0 Tail-borrow strict physical conservation across ALL 4 tail combinations!
    two_eq = {"a": {"status": "active", "weight": 0.5}, "b": {"status": "active", "weight": 0.5}}
    for t7 in (False, True):
        for t5 in (False, True):
            rt = dual_window_allocate(
                two_eq,
                spent_7d={"a": 0.0, "b": 0.0},
                spent_5h={"a": 0.0, "b": 0.0},
                cap_7d=200.0,
                cap_5h=100.0,
                official_rem_7d_pct=100.0,
                official_rem_5h_pct=100.0,
                tail_7d=t7,
                tail_5h=t5,
            )
            assert abs(sum(rt["w_rem"].values()) - 200.0) < 1e-6, f"7d tail double-counted: {rt['w_rem']}"
            assert abs(sum(rt["a_rem"].values()) - 100.0) < 1e-6, f"5h tail double-counted: {rt['a_rem']}"
            for m in two_eq:
                assert rt["a_rem"][m] <= rt["w_rem"][m] + 1e-9

    # 9. Grid stress test (conservation, strict 7d->5h cap, paused member with positive raw weight, invariance)
    meta_sets = [
        {"a": {"status": "active", "weight": 1 / 3}, "b": {"status": "active", "weight": 1 / 3}, "c": {"status": "active", "weight": 1 / 3}},
        {"a": {"status": "active", "weight": 0.5}, "b": {"status": "active", "weight": 0.3}, "c": {"status": "active", "weight": 0.2}},
        {"a": {"status": "active", "weight": 0.5}, "b": {"status": "active", "weight": 0.5}, "c": {"status": "paused", "weight": 0.5}},
    ]
    checked = 0
    for meta in meta_sets:
        for xa7 in (0.0, 40.0, 120.0, 240.0):
            for xb7 in (0.0, 60.0, 180.0):
                for xc7 in (0.0, 30.0):
                    s7 = {"a": xa7, "b": xb7, "c": xc7}
                    rem7_pct = max(0.0, (300.0 - (xa7 + xb7 + xc7)) / 300.0 * 100.0)
                    for xa5 in (0.0, 20.0, 65.0):
                        for xb5 in (0.0, 15.0, 50.0):
                            s5 = {"a": xa5, "b": xb5, "c": 0.0}
                            rem5_pct = max(0.0, (100.0 - (xa5 + xb5)) / 100.0 * 100.0)
                            res = dual_window_allocate(meta, s7, s5, 300.0, 100.0, rem7_pct, rem5_pct)
                            b7_exp = max(0.0, 300.0 - (xa7 + xb7 + xc7))
                            b5_exp = max(0.0, 100.0 - (xa5 + xb5))
                            assert sum(res["w_rem"].values()) <= b7_exp + 1e-9
                            assert sum(res["a_rem"].values()) <= min(b5_exp, b7_exp) + 1e-9
                            for m in meta:
                                assert res["a_rem"][m] <= res["w_rem"][m] + 1e-9
                                if meta[m]["status"] != "active":
                                    assert res["w_rem"][m] == 0.0 and res["a_rem"][m] == 0.0 and res["status_7d"][m] == "N_A"
                            # Invariance when 'a' spends delta <= a_rem['a']
                            if res["a_rem"]["a"] > 1.0:
                                delta = res["a_rem"]["a"] * 0.5
                                s7_n = dict(s7, a=s7["a"] + delta)
                                s5_n = dict(s5, a=s5["a"] + delta)
                                res_n = dual_window_allocate(
                                    meta, s7_n, s5_n, 300.0, 100.0,
                                    max(0.0, (b7_exp - delta) / 300.0 * 100.0),
                                    max(0.0, (b5_exp - delta) / 100.0 * 100.0),
                                )
                                for other in ("b", "c"):
                                    assert abs(res_n["w_rem"][other] - res["w_rem"][other]) < 1e-6
                                    assert abs(res_n["a_rem"][other] - res["a_rem"][other]) < 1e-6
                            checked += 1
    return checked


def validate_json_and_samples():
    schemas = sorted(glob.glob("schema/json/*.schema.json"))
    samples = sorted(glob.glob("schema/examples/*.sample.json"))
    assert len(schemas) == 8, f"Expected 8 schemas, got {len(schemas)}"
    assert len(samples) == 6, f"Expected 6 samples, got {len(samples)}"

    loaded_schemas = {}
    for p in schemas:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
        fn = os.path.basename(p)
        expected_id = f"https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/schema/json/{fn}"
        assert obj.get("$id") == expected_id, f"{p}: unexpected $id {obj.get('$id')}"
        loaded_schemas[fn] = obj

    ue_schema = loaded_schemas["usage-event.schema.json"]
    assert ue_schema.get("additionalProperties") is False
    for forbidden in ("user_id", "device_id", "pool_id", "api_usd", "quota_usd"):
        assert forbidden not in ue_schema["properties"], f"usage-event must not include {forbidden}"

    gc_schema = loaded_schemas["group-config.schema.json"]
    assert "members" not in gc_schema["properties"], "members must live solely in D1 members table"
    assert gc_schema["properties"]["calibration"]["properties"]["auto_median_samples"]["const"] == 3
    assert gc_schema["properties"]["calibration"]["properties"]["redrift_threshold_pct"]["const"] == 25.0

    ca_schema = loaded_schemas["calibration-anchor.schema.json"]
    assert ca_schema["$defs"]["QuotaAnchorItem"]["properties"]["account_verified"]["const"] is True

    sample_map = {
        "usage-event.sample.json": "usage-event.schema.json",
        "calibration-anchor.sample.json": "calibration-anchor.schema.json",
        "model-prices.sample.json": "model-prices.schema.json",
        "device-config.sample.json": "device-config.schema.json",
        "group-config.sample.json": "group-config.schema.json",
        "local-state-cache.sample.json": "local-state-cache.schema.json",
    }
    loaded_samples = {}
    for p in samples:
        with open(p, "r", encoding="utf-8") as f:
            obj = json.load(f)
        fn = os.path.basename(p)
        loaded_samples[fn] = obj
        check_json_contract(loaded_schemas[sample_map[fn]], obj, fn)

    gc = loaded_samples["group-config.sample.json"]
    assert gc["fairness"]["warn_pct"] < gc["fairness"]["near_limit_pct"] < 100

    mp = loaded_samples["model-prices.sample.json"]
    suffix_re = re.compile(mp["effort_suffix_regex"])
    assert suffix_re.search("gemini-4-carbon-high")
    assert not suffix_re.search("gemini-pro-orchestrator")
    assert mp["models"]["gemini-4-carbon"]["quota_multiplier"] == 3.0
    assert mp["models"]["gemini-4-neon"]["quota_multiplier"] == 1.0

    dc = loaded_samples["device-config.sample.json"]
    assert len(dc["groups"]) >= 2, "device-config sample must demonstrate multi-group config"
    for g in dc["groups"]:
        assert "~" not in g["state_cache_path"]
    for wr in dc["watch_roots"]:
        assert "~" not in wr["path"]

    checked = verify_dual_window_invariants(loaded_samples["local-state-cache.sample.json"])
    print(f"OK JSON & MATH: {len(schemas)} schemas, {len(samples)} samples, and {checked} dual-window cases + edge invariants validated")


def validate_yaml():
    yamls = ["schema/openapi/hub-api.v1.yaml"] + sorted(glob.glob(".github/ISSUE_TEMPLATE/*.yml"))
    assert len(yamls) >= 1
    ruby_code = 'require "yaml"; ARGV.each { |f| YAML.safe_load(File.read(f), aliases: true) }'
    subprocess.run(["ruby", "-e", ruby_code, *yamls], check=True)
    print(f"OK YAML: {len(yamls)} YAML files validated")


def validate_svgs():
    svgs = sorted(glob.glob("docs/assets/*.svg"))
    assert len(svgs) == 5, f"Expected 5 SVGs, got {len(svgs)}"
    for p in svgs:
        txt = open(p, "r", encoding="utf-8").read()
        ET.fromstring(txt)
        assert "@keyframes" in txt, f"{p}: missing @keyframes"
        assert "prefers-color-scheme: dark" in txt, f"{p}: missing dark mode support"
        assert "prefers-reduced-motion: reduce" in txt, f"{p}: missing reduced motion support"
        assert "<script" not in txt.lower(), f"{p}: forbidden <script>"
        assert "<animate" not in txt.lower(), f"{p}: forbidden SMIL <animate>"
        for stale in ("HMAC", "EWMA", "触发器", "24~36", "source_root_id", "is_cron"):
            assert stale not in txt, f"{p}: stale v1 text {stale!r} still present"
        urls = re.findall(r"https?://[^\s\"'<>)]+", txt)
        bad_urls = [u for u in urls if u != "http://www.w3.org/2000/svg"]
        assert not bad_urls, f"{p}: forbidden external URLs {bad_urls}"
    print(f"OK SVG: {len(svgs)} SVGs validated (zero stale v1 terms)")


def validate_markdown_links():
    ignored_dirs = {"node_modules", "dist", ".wrangler", ".git"}
    md_files = sorted(
        p for p in glob.glob("**/*.md", recursive=True)
        if not (set(os.path.normpath(p).split(os.sep)) & ignored_dirs)
    )
    link_re = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
    broken = []
    for md in md_files:
        content = open(md, "r", encoding="utf-8").read()
        for target in link_re.findall(content):
            if target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            clean = target.split("#", 1)[0]
            if not clean:
                continue
            resolved = os.path.normpath(os.path.join(os.path.dirname(md), clean))
            if not os.path.exists(resolved):
                broken.append((md, target, resolved))
    assert not broken, f"Broken markdown links: {broken}"
    print(f"OK LINKS: {len(md_files)} markdown files checked, 0 broken relative links")


def validate_sqlite():
    ddl = open("hub/migrations/0001_initial.sql", "r", encoding="utf-8").read()
    qsql = open("schema/d1/queries.sql", "r", encoding="utf-8").read()
    conn = sqlite3.connect(":memory:")
    conn.executescript(ddl)

    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
    triggers = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='trigger'").fetchall()]
    assert len(tables) == 8, f"Expected 8 tables (with groups and global_kv), got {len(tables)}: {tables}"
    assert len(triggers) == 0, f"Expected 0 triggers in v2.1, got {triggers}"

    conn.executescript("""
    INSERT INTO groups (group_id, name, plan_tier, status)
    VALUES ('home-ultra', '主家庭组', 'ultra_20x', 'active'),
           ('friends-pro', '朋友拼车组', 'pro_1x', 'active');
    INSERT INTO members (group_id, user_id, display_name, role, status, share_weight, web_token_hash)
    VALUES ('home-ultra', 'alice', 'Alice', 'admin', 'active', 0.5, 'wtok_a'),
           ('home-ultra', 'bob', 'Bob', 'member', 'active', 0.5, 'wtok_b'),
           ('home-ultra', 'carol', 'Carol', 'member', 'removed', 0.5, 'wtok_c'),
           ('friends-pro', 'alice', 'Alice', 'member', 'active', 0.5, 'wtok_a2');
    INSERT INTO devices (group_id, device_id, user_id, token_hash, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until)
    VALUES ('home-ultra', 'alice-mac', 'alice', 'tok_a', 'macos', '0.1.0', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z'),
           ('home-ultra', 'carol-mac', 'carol', 'tok_c', 'macos', '0.1.0', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z'),
           ('friends-pro', 'alice-pro', 'alice', 'tok_a2', 'macos', '0.1.0', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z');
    INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, expires_at)
    VALUES ('sess_a', 'home-ultra', 'alice', 'admin_token', '2026-12-13T12:00:00Z'),
           ('sess_c', 'home-ultra', 'carol', 'member_link', '2026-12-13T12:00:00Z');
    INSERT INTO quota_windows (group_id, pool_id, window_type, cap_usd, cap_source, remaining_pct, reset_at, accounting_started_at, source, observed_at)
    VALUES ('home-ultra', 'gemini', '5h', 150.0, 'auto_median', 64.0, '2026-12-06T17:00:00Z', '2026-12-06T12:00:00Z', 't3_cache', '2026-12-06T14:30:00Z'),
           ('home-ultra', 'gemini', '7d', 600.0, 'auto_median', 62.0, '2026-12-13T08:07:13Z', '2026-12-06T08:07:13Z', 't3_cache', '2026-12-06T14:30:00Z'),
           ('home-ultra', '3p', '5h', 12.5, 'preset', 100.0, NULL, NULL, 't3_cache', '2026-12-06T14:30:00Z'),
           ('home-ultra', '3p', '7d', 25.0, 'preset', 100.0, NULL, NULL, 't3_cache', '2026-12-06T14:30:00Z');
    INSERT OR IGNORE INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts)
    VALUES
      ('home-ultra', 'ev1', 'alice', 'alice-mac', 'antigravity-app', 'gemini-4-neon', 'gemini', 1000, 5000, 0, 300, 0.01, 1.0, 0.01, 0, '2026-12-06T12:00:00Z'),
      ('home-ultra', 'ev2', 'alice', 'alice-mac', 't3-code', 'gemini-4-carbon', 'gemini', 1000, 5000, 0, 300, 0.02, 3.0, 0.06, 0, '2026-12-06T12:15:00Z'),
      ('home-ultra', 'ev3', 'alice', 'alice-mac', 'antigravity-cli', 'claude-opus-5-5', '3p', 1000, 5000, 200, 300, 0.03, 1.0, 0.03, 0, '2026-12-06T12:20:00Z'),
      ('friends-pro', 'ev1', 'alice', 'alice-pro', 't3-code', 'gemini-4-neon', 'gemini', 9999, 9999, 0, 999, 9.99, 1.0, 9.99, 0, '2026-12-06T12:05:00Z');
    INSERT OR IGNORE INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts)
    VALUES ('home-ultra', 'ev2', 'alice', 'alice-mac', 't3-code', 'gemini-4-carbon', 'gemini', 1000, 5000, 0, 300, 0.02, 3.0, 0.06, 0, '2026-12-06T12:15:00Z');
    INSERT INTO config_kv (group_id, key, value_json) VALUES ('home-ultra', 'state_version', '1');
    """)

    # P0-5 live SQLite verification: removed member carol MUST fail BOTH device auth and web session auth!
    assert conn.execute(
        "SELECT d.device_id FROM devices d JOIN members m ON m.group_id = d.group_id AND m.user_id = d.user_id WHERE d.token_hash = 'tok_c' AND d.status = 'active' AND m.status != 'removed'"
    ).fetchone() is None, "Removed member passed device auth!"
    assert conn.execute(
        "SELECT s.user_id FROM web_sessions s JOIN members m ON m.group_id = s.group_id AND m.user_id = s.user_id WHERE s.session_hash = 'sess_c' AND s.expires_at > '2026-12-06T12:00:00Z' AND m.status != 'removed'"
    ).fetchone() is None, "Removed member passed web session auth!"

    # Cross-group isolation check: querying home-ultra must NEVER see friends-pro's $9.99 event!
    row = conn.execute(
        "SELECT COUNT(*), ROUND(SUM(api_usd), 4), ROUND(SUM(quota_usd), 4) FROM usage_events WHERE group_id='home-ultra' AND pool_id='gemini'"
    ).fetchone()
    assert row == (2, 0.03, 0.07), f"Dual-track USD, idempotency, or group isolation mismatch: {row}"

    q4_row = conn.execute("""
        SELECT COALESCE(SUM(CASE WHEN event_ts >= '2026-12-06T11:28:00Z' AND event_ts <= '2026-12-06T11:32:00Z' THEN 1 ELSE 0 END), 0),
               COALESCE(SUM(CASE WHEN event_ts >= '2026-12-06T12:13:00Z' AND event_ts <= '2026-12-06T12:17:00Z' THEN 1 ELSE 0 END), 0),
               ROUND(COALESCE(SUM(CASE WHEN event_ts > '2026-12-06T11:30:00Z' AND event_ts <= '2026-12-06T12:15:00Z' THEN quota_usd ELSE 0 END), 0.0), 4),
               COALESCE(SUM(CASE WHEN event_ts > '2026-12-06T11:30:00Z' AND event_ts <= '2026-12-06T12:15:00Z' THEN is_unpriced ELSE 0 END), 0)
        FROM usage_events
        WHERE group_id = 'home-ultra' AND pool_id = 'gemini' AND event_ts >= '2026-12-06T11:28:00Z' AND event_ts <= '2026-12-06T12:17:00Z'
    """).fetchone()
    assert q4_row == (0, 1, 0.07, 0), f"Q4 quiet-margin / delta split mismatch: {q4_row}"

    stmts = [
        s.strip()
        for s in qsql.split(";")
        if s.strip() and any(l and not l.startswith("--") for l in s.strip().splitlines())
    ]
    assert len(stmts) == 12, f"Expected 12 queries in queries.sql, got {len(stmts)}"
    for i, stmt in enumerate(stmts, 1):
        plan = [r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {stmt}").fetchall()]
        plan_str = " | ".join(plan)
        assert "SCAN" not in plan_str, f"Q{i} has full-table SCAN: {plan_str}"
        assert "SEARCH" in plan_str, f"Q{i} missing SEARCH index: {plan_str}"
        conn.execute(stmt).fetchall()

    # Runtime auxiliary SQL queries (groups listing, enroll lookup, session invalidation, Cron cleanup) must also have 0 SCANs
    runtime_stmts = [
        "SELECT group_id FROM groups WHERE status = 'active' ORDER BY created_at ASC, group_id ASC LIMIT 1",
        "SELECT group_id, value_json FROM config_kv WHERE key = 'enroll:abc' LIMIT 1",
        "DELETE FROM web_sessions WHERE group_id = 'home-ultra' AND user_id = 'alice'",
        "SELECT g.group_id, kv.value_json FROM groups g LEFT JOIN config_kv kv ON kv.group_id = g.group_id AND kv.key = 'group_config' WHERE g.status IN ('active', 'archived')",
        "DELETE FROM config_kv WHERE key >= 'enroll:' AND key < 'enroll;' AND json_extract(value_json, '$.expires_at') <= '2026-12-06T12:00:00Z'",
        "DELETE FROM usage_events WHERE rowid IN (SELECT rowid FROM usage_events WHERE group_id = 'home-ultra' AND event_ts < '2026-11-06T00:00:00Z' LIMIT 500)",
        "SELECT DISTINCT user_id FROM usage_events WHERE group_id = 'home-ultra' AND backfill_id = 'bf_20261208T000000Z_a1b2c3d4'",
        "DELETE FROM usage_events WHERE group_id = 'home-ultra' AND backfill_id = 'bf_20261208T000000Z_a1b2c3d4' AND user_id = 'alice' AND device_id = 'alice-mac'",
    ]
    for i, stmt in enumerate(runtime_stmts, 1):
        plan = [r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {stmt}").fetchall()]
        plan_str = " | ".join(plan)
        assert "SCAN" not in plan_str, f"Runtime Q{i} has full-table SCAN: {plan_str}"
        assert "SEARCH" in plan_str, f"Runtime Q{i} missing SEARCH index: {plan_str}"

    print(f"OK SQLITE: {len(tables)} tables + 0 triggers + multi-group isolation + removed-member auth guard + {len(stmts)} canonical + {len(runtime_stmts)} runtime indexed queries verified (0 SCANs)")


def validate_plugin():
    pj_path = os.path.join("plugin", "plugin.json")
    hj_path = os.path.join("plugin", "hooks.json")
    with open(pj_path, "r", encoding="utf-8") as f:
        pj = json.load(f)
    for req in ("name", "version", "description"):
        assert isinstance(pj.get(req), str) and pj[req].strip(), f"{pj_path}: missing {req}"
    assert "hooks" not in pj, f"{pj_path}: native Antigravity plugins declare hooks in plugin/hooks.json, not plugin.json"

    with open(hj_path, "r", encoding="utf-8") as f:
        hj = json.load(f)
    assert isinstance(hj, dict) and len(hj) >= 1, f"{hj_path}: expected top-level hook map"
    found_pre = False
    for hook_name, spec in hj.items():
        assert isinstance(spec, dict), f"{hj_path}.{hook_name}: expected object"
        pre_list = spec.get("PreInvocation")
        if pre_list is None:
            continue
        assert isinstance(pre_list, list) and len(pre_list) >= 1, f"{hj_path}.{hook_name}.PreInvocation: expected non-empty flat handler array"
        for idx, handler in enumerate(pre_list):
            assert isinstance(handler, dict), f"{hj_path}.{hook_name}.PreInvocation[{idx}]: expected object"
            assert "hooks" not in handler and "matcher" not in handler, (
                f"{hj_path}.{hook_name}.PreInvocation[{idx}]: PreInvocation uses flat handler objects (no matcher/hooks wrapper)"
            )
            assert handler.get("type", "command") == "command", f"{hj_path}.{hook_name}.PreInvocation[{idx}]: unsupported type"
            cmd = handler.get("command", "")
            assert isinstance(cmd, str) and cmd.strip(), f"{hj_path}.{hook_name}.PreInvocation[{idx}]: missing command"
            cmd_path = os.path.normpath(os.path.join("plugin", cmd.split()[0]))
            assert os.path.isfile(cmd_path) and os.access(cmd_path, os.X_OK), (
                f"{hj_path}.{hook_name}.PreInvocation[{idx}]: command script {cmd_path!r} must exist and be executable"
            )
            timeout = handler.get("timeout", 30)
            assert isinstance(timeout, int) and not isinstance(timeout, bool) and 1 <= timeout <= 30, (
                f"{hj_path}.{hook_name}.PreInvocation[{idx}]: timeout must be integer seconds in [1, 30], got {timeout!r}"
            )
            found_pre = True
    assert found_pre, f"{hj_path}: missing PreInvocation hook handler"
    print("OK PLUGIN: plugin/plugin.json and plugin/hooks.json match Antigravity native hook schema")


def main():
    os.chdir(REPO_ROOT)
    validate_json_and_samples()
    validate_yaml()
    validate_svgs()
    validate_markdown_links()
    validate_sqlite()
    validate_plugin()
    print("ALL CHECKS PASSED")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"VALIDATION FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
