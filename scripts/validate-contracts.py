#!/usr/bin/env python3
"""Contract, Schema, Math, SQLite Trigger/Index, SVG, YAML, and Markdown Link Validator for agy-fairshare."""

from datetime import datetime, timezone
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
import xml.etree.ElementTree as ET


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UTC_SECOND_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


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


def weighted_water_fill(active_ids, weights, used, a_total):
    """Reference implementation of ADR-0007 Weighted Water-Filling conservation check."""
    remaining = set(active_ids)
    budget = a_total
    caps = {}
    while remaining:
        w_sum = sum(weights[a] for a in remaining)
        cands = {a: (weights[a] / w_sum) * budget for a in remaining}
        over = [a for a in remaining if used[a] >= cands[a] - 1e-12]
        if not over:
            for a in remaining:
                caps[a] = cands[a]
            break
        for a in over:
            caps[a] = used[a]
            remaining.remove(a)
        budget = max(0.0, budget - sum(used[a] for a in over))
    return caps


def parse_utc(ts):
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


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
    for forbidden in ("user_id", "device_id", "pool_id"):
        assert forbidden not in ue_schema["properties"], f"usage-event must not include {forbidden}"

    dc_schema = loaded_schemas["device-config.schema.json"]
    assert "cache_ttl_guard" not in dc_schema["properties"], "cache_ttl_guard must be removed from v1"
    assert dc_schema["properties"]["watch_roots"]["minItems"] == 0, "watch_roots must allow 0 items for T3-only users"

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
        schema_fn = sample_map[fn]
        check_json_contract(loaded_schemas[schema_fn], obj, fn)

    # Mathematical & semantic self-consistency assertions
    ls = loaded_samples["local-state-cache.sample.json"]
    synced_dt = parse_utc(ls["synced_at"])
    reset_5h_dt = parse_utc(ls["pools"]["gemini"]["w5h"]["reset_at"])
    progress_pct = round((18000 - (reset_5h_dt - synced_dt).total_seconds()) / 18000 * 100, 1)
    assert progress_pct == ls["pools"]["gemini"]["window_5h_progress_pct"], (
        f"5h progress mismatch: computed {progress_pct}, sample {ls['pools']['gemini']['window_5h_progress_pct']}"
    )
    assert ls["pools"]["gemini"]["w5h"]["user_budget_usd"] == 6.09
    assert ls["pools"]["gemini"]["w5h"]["user_budget_pct"] == 79.1
    assert ls["pools"]["gemini"]["w7d"]["user_budget_usd"] == 38.4
    assert ls["pools"]["gemini"]["w7d"]["user_budget_pct"] == 37.0
    assert ls["pools"]["gemini"]["window_5h_state"] == "calibrated_active"
    assert ls["pools"]["gemini"]["member_7d_exhausted"] is False
    assert ls["pools"]["3p"]["w5h"]["calibration_confidence"] == "low"
    assert ls["pools"]["3p"]["w7d"]["calibration_confidence"] == "low"
    assert ls["pools"]["3p"]["window_5h_state"] == "idle"
    assert ls["pools"]["3p"]["member_7d_exhausted"] is False

    # Verify Weighted Water-Filling math (baseline + overspend conservation)
    caps_base = weighted_water_fill(["a", "b"], {"a": 1 / 3, "b": 1 / 3}, {"a": 0.32, "b": 0.23}, 0.812)
    assert abs(caps_base["a"] * 15.0 - 6.09) < 1e-6
    caps_over = weighted_water_fill(["a", "b"], {"a": 1 / 3, "b": 1 / 3}, {"a": 0.60, "b": 0.00}, 0.812)
    assert abs(caps_over["a"] - 0.60) < 1e-9
    assert abs(caps_over["b"] - 0.212) < 1e-9
    assert abs(caps_over["a"] + caps_over["b"] + 0.188 - 1.0) < 1e-9

    dc = loaded_samples["device-config.sample.json"]
    assert dc["t3_auto_discovery"]["enabled"] is True
    assert dc["t3_auto_discovery"]["read_t3_limits_cache"] is True
    assert dc["t3_auto_discovery"]["enable_usage_home_probe"] is True
    assert "~" not in dc["state_cache_path"]
    for wr in dc["watch_roots"]:
        assert "~" not in wr["path"] and "<hash>" not in wr["path"]

    mp = loaded_samples["model-prices.sample.json"]
    assert mp["upstream_source"]["name"] == "models_dev"
    assert mp["upstream_source"]["url"] == "https://models.dev/api.json"
    assert mp["first_party_providers_only"] is True
    assert mp["allowed_providers"] == ["google", "anthropic"]
    suffix_re = re.compile(mp["effort_suffix_regex"])
    assert suffix_re.search("gemini-4-neon-xhigh"), "effort_suffix_regex missed -xhigh"
    assert suffix_re.search("claude-opus-5-5-medium"), "effort_suffix_regex missed -medium"
    assert not suffix_re.search("gemini-pro-orchestrator"), "effort_suffix_regex must NOT strip -orchestrator"
    assert mp["resolved_prices"]["gemini-4-hydrogen"]["cache_read_per_1m_usd"] == 0.075
    assert "gemini-4-argon" in mp["resolved_prices"]
    assert mp["resolved_prices"]["claude-opus-5-5"]["cache_creation_per_1m_usd"] == 5.0

    ue = loaded_samples["usage-event.sample.json"]
    assert ue["cache_creation_tokens"] == 0
    assert "pool_id" not in ue

    print(f"OK JSON: {len(schemas)} schemas, {len(samples)} samples, and ADR-0007 water-filling math validated")


def validate_yaml():
    yamls = ["schema/openapi/hub-api.v1.yaml"] + sorted(glob.glob(".github/ISSUE_TEMPLATE/*.yml"))
    assert len(yamls) == 4, f"Expected 4 YAML files, got {len(yamls)}"
    ruby_code = (
        'require "yaml"; ARGV.each { |f| YAML.safe_load(File.read(f), aliases: true) }'
    )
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
        urls = re.findall(r"https?://[^\s\"'<>)]+", txt)
        bad_urls = [u for u in urls if u != "http://www.w3.org/2000/svg"]
        assert not bad_urls, f"{p}: forbidden external URLs {bad_urls}"
    print(f"OK SVG: {len(svgs)} SVGs validated")


def validate_markdown_links():
    md_files = sorted(glob.glob("**/*.md", recursive=True))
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
    ddl = open("schema/d1/0001_initial.sql", "r", encoding="utf-8").read()
    qsql = open("schema/d1/queries.sql", "r", encoding="utf-8").read()
    conn = sqlite3.connect(":memory:")
    conn.executescript(ddl)

    conn.executescript("""
    INSERT INTO members (user_id, display_name, role, status, share_weight, email_hmac)
    VALUES ('alice', 'Alice', 'admin', 'active', 0.5, 'hmac_a'),
           ('bob', 'Bob', 'member', 'active', 0.5, 'hmac_b');
    INSERT INTO devices (device_id, user_id, token_hash, os, agent_version, device_enrolled_at, last_seen_at)
    VALUES ('alice-mac', 'alice', 'tok_a', 'macos', '0.1.0', '2026-12-06T12:00:00Z', '2026-12-06T12:00:00Z');
    INSERT INTO invites (invite_code_hash, purpose, user_id, created_by, expires_at)
    VALUES ('inv_a', 'device_enroll', 'bob', 'alice', '2026-12-07T12:00:00Z');
    INSERT INTO web_sessions (session_hash, user_id, auth_method, expires_at)
    VALUES ('sess_a', 'alice', 'admin_token', '2026-12-13T12:00:00Z');
    INSERT INTO model_pools (pool_id, display_name, estimated_cap_5h_usd, estimated_cap_7d_usd)
    VALUES ('gemini', 'Gemini Pool', 15.0, 120.0),
           ('3p', '3P Pool', 12.0, 90.0);
    INSERT OR IGNORE INTO usage_events (event_id, user_id, device_id, source_root_id, surface, client_app, model, pool_id, input_tokens, cache_read_tokens, output_tokens, thinking_tokens, api_equiv_usd, event_ts)
    VALUES
      ('ev1', 'alice', 'alice-mac', 'agy_app', 'app', 'antigravity-app', 'gemini-4-neon', 'gemini', 1000, 5000, 300, 0, 0.01, '2026-12-06T12:00:00Z'),
      ('ev2', 'alice', 'alice-mac', 'agy_ide', 'ide', 'antigravity-ide', 'gemini-4-neon', 'gemini', 1000, 5000, 300, 0, 0.01, '2026-12-06T12:05:00Z'),
      ('ev3', 'alice', 'alice-mac', 'agy_cli', 'cli', 'antigravity-cli', 'claude-sonnet-5-5', '3p', 1000, 5000, 300, 0, 0.02, '2026-12-06T12:10:00Z'),
      ('ev4', 'alice', 'alice-mac', 't3_auto_antigravity', 'acp', 't3-code', 'gemini-4-carbon', 'gemini', 1000, 5000, 300, 0, 0.03, '2026-12-06T12:15:00Z');
    -- Simulate network retry with duplicate ev1: trigger MUST NOT double-count!
    INSERT OR IGNORE INTO usage_events (event_id, user_id, device_id, source_root_id, surface, client_app, model, pool_id, input_tokens, cache_read_tokens, output_tokens, thinking_tokens, api_equiv_usd, event_ts)
    VALUES ('ev1', 'alice', 'alice-mac', 'agy_app', 'app', 'antigravity-app', 'gemini-4-neon', 'gemini', 1000, 5000, 300, 0, 0.01, '2026-12-06T12:00:00Z');
    INSERT INTO calibration_anchors (anchor_id, pool_id, window_type, reported_remaining_pct, reported_reset_at, reporter_user_id, reporter_device_id, had_active_sessions, is_baseline, source, observed_at)
    VALUES ('cal1', 'gemini', '5h', 80.5, '2026-12-06T17:00:00Z', 'alice', 'alice-mac', 0, 0, 't3_limits_cache', '2026-12-06T12:30:00Z');
    INSERT INTO member_pool_state (user_id, pool_id, last_level, last_cap_5h_pct, last_active_at)
    VALUES ('alice', 'gemini', 'L1_BLUE', 40.6, '2026-12-06T12:15:00Z');
    INSERT INTO notification_log (notif_id, dedupe_key, severity, category, channel)
    VALUES ('n1', 'level:alice:gemini:L3_ORANGE', 'warning', 'level_threshold', 'feishu_webhook');
    INSERT INTO config_kv (key, value_json) VALUES ('state_version', '1');
    """)

    # Verify AFTER INSERT trigger populated usage_hourly and usage_daily_rollups atomically without duplicate double-counting
    hourly_row = conn.execute(
        "SELECT step_count, ROUND(api_equiv_usd, 4) FROM usage_hourly WHERE hour_utc='2026-12-06T12:00:00Z' AND user_id='alice' AND pool_id='gemini'"
    ).fetchone()
    assert hourly_row == (3, 0.05), f"Trigger hourly mismatch (retry double-count?): {hourly_row}"

    rollup_row = conn.execute(
        "SELECT step_count, ROUND(api_equiv_usd, 4) FROM usage_daily_rollups WHERE date_utc='2026-12-06' AND user_id='alice' AND client_app='antigravity-app'"
    ).fetchone()
    assert rollup_row == (1, 0.01), f"Trigger rollup mismatch (retry double-count?): {rollup_row}"

    stmts = [
        s.strip()
        for s in qsql.split(";")
        if s.strip() and any(l and not l.startswith("--") for l in s.strip().splitlines())
    ]
    assert len(stmts) == 16, f"Expected 16 queries in queries.sql, got {len(stmts)}"
    for i, stmt in enumerate(stmts, 1):
        plan = [r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {stmt}").fetchall()]
        plan_str = " | ".join(plan)
        assert "SCAN" not in plan_str, f"Q{i} has full-table SCAN: {plan_str}"
        assert "SEARCH" in plan_str, f"Q{i} missing SEARCH index: {plan_str}"
        conn.execute(stmt).fetchall()
    print(f"OK SQLITE: 12 tables + AFTER INSERT idempotent trigger + {len(stmts)} indexed queries verified (0 SCANs)")


def main():
    os.chdir(REPO_ROOT)
    validate_json_and_samples()
    validate_yaml()
    validate_svgs()
    validate_markdown_links()
    validate_sqlite()
    print("ALL CHECKS PASSED")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"VALIDATION FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
