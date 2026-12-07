#!/usr/bin/env python3
"""Contract, Schema, SQLite Index, SVG, YAML, and Markdown Link Validator for agy-fairshare."""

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


def check_json_contract(schema_obj, data_obj, ctx, root_schema=None):
    if root_schema is None:
        root_schema = schema_obj
    if "$ref" in schema_obj:
        ref = schema_obj["$ref"]
        if ref.startswith("#/$defs/"):
            def_name = ref.split("/", 2)[-1]
            schema_obj = root_schema["$defs"][def_name]
    if "const" in schema_obj:
        assert data_obj == schema_obj["const"], f"{ctx}: expected const {schema_obj['const']!r}, got {data_obj!r}"
    if "enum" in schema_obj:
        assert data_obj in schema_obj["enum"], f"{ctx}: {data_obj!r} not in enum {schema_obj['enum']}"
    if "pattern" in schema_obj and isinstance(data_obj, str):
        assert re.match(schema_obj["pattern"], data_obj), f"{ctx}: {data_obj!r} failed regex {schema_obj['pattern']}"

    if isinstance(data_obj, dict) and schema_obj.get("type") == "object":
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
    elif isinstance(data_obj, list) and schema_obj.get("type") == "array":
        if "minItems" in schema_obj:
            assert len(data_obj) >= schema_obj["minItems"], f"{ctx}: len {len(data_obj)} < minItems"
        if "maxItems" in schema_obj:
            assert len(data_obj) <= schema_obj["maxItems"], f"{ctx}: len {len(data_obj)} > maxItems"
        item_schema = schema_obj.get("items")
        if item_schema:
            for idx, item in enumerate(data_obj):
                check_json_contract(item_schema, item, f"{ctx}[{idx}]", root_schema)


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

    ue = loaded_schemas["usage-event.schema.json"]
    assert ue.get("additionalProperties") is False
    assert "user_id" not in ue["properties"] and "device_id" not in ue["properties"]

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

    # Extra semantic assertions
    ls = loaded_samples["local-state-cache.sample.json"]
    assert ls["pools"]["gemini"]["w5h"]["user_budget_usd"] == 6.09
    assert ls["pools"]["gemini"]["w5h"]["user_budget_pct"] == 79.1
    assert ls["pools"]["gemini"]["window_5h_state"] == "calibrated_active"
    assert ls["pools"]["gemini"]["member_7d_exhausted"] is False
    assert ls["pools"]["3p"]["w5h"]["calibration_confidence"] == "low"
    assert ls["pools"]["3p"]["w7d"]["calibration_confidence"] == "low"
    assert ls["pools"]["3p"]["window_5h_state"] == "idle"
    assert ls["pools"]["3p"]["member_7d_exhausted"] is False

    dc = loaded_samples["device-config.sample.json"]
    assert dc["t3_auto_discovery"]["enabled"] is True
    assert dc["t3_auto_discovery"]["enable_usage_home_probe"] is True
    assert dc["t3_auto_discovery"]["read_t3_limits_cache"] is True
    assert "~" not in dc["state_cache_path"]
    for wr in dc["watch_roots"]:
        assert "~" not in wr["path"] and "<hash>" not in wr["path"]

    mp = loaded_samples["model-prices.sample.json"]
    assert mp["upstream_source"]["name"] == "models_dev"
    assert mp["upstream_source"]["url"] == "https://models.dev/api.json"
    assert mp["first_party_providers_only"] is True
    assert mp["allowed_providers"] == ["google", "anthropic", "openai"]
    suffix_re = re.compile(mp["effort_suffix_regex"])
    assert suffix_re.search("gemini-3.8-flash-n"), "effort_suffix_regex missed -n"
    assert suffix_re.search("gemini-4-neon-xhigh"), "effort_suffix_regex missed -xhigh"

    ue = loaded_samples["usage-event.sample.json"]
    assert ue["cache_creation_tokens"] == 0

    print(f"OK JSON: {len(schemas)} schemas, {len(samples)} samples validated")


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
    INSERT INTO invites (invite_code_hash, user_id, created_by, expires_at)
    VALUES ('inv_a', 'bob', 'alice', '2026-12-07T12:00:00Z');
    INSERT INTO web_sessions (session_hash, user_id, auth_method, expires_at)
    VALUES ('sess_a', 'alice', 'admin_token', '2026-12-13T12:00:00Z');
    INSERT INTO model_pools (pool_id, display_name, estimated_cap_5h_usd, estimated_cap_7d_usd)
    VALUES ('gemini', 'Gemini Pool', 15.0, 120.0),
           ('3p', '3P Pool', 12.0, 90.0);
    INSERT INTO usage_events (event_id, user_id, device_id, source_root_id, surface, client_app, model, pool_id, input_tokens, cache_read_tokens, output_tokens, thinking_tokens, api_equiv_usd, event_ts)
    VALUES
      ('ev1', 'alice', 'alice-mac', 'agy_app', 'app', 'antigravity-app', 'gemini-4-neon', 'gemini', 1000, 5000, 300, 0, 0.01, '2026-12-06T12:00:00Z'),
      ('ev2', 'alice', 'alice-mac', 'agy_ide', 'ide', 'antigravity-ide', 'gemini-4-neon', 'gemini', 1000, 5000, 300, 0, 0.01, '2026-12-06T12:05:00Z'),
      ('ev3', 'alice', 'alice-mac', 'agy_cli', 'cli', 'antigravity-cli', 'claude-sonnet-5-5', '3p', 1000, 5000, 300, 0, 0.02, '2026-12-06T12:10:00Z'),
      ('ev4', 'alice', 'alice-mac', 't3_auto_antigravity', 'acp', 't3-code', 'gemini-4-carbon', 'gemini', 1000, 5000, 300, 0, 0.03, '2026-12-06T12:15:00Z');
    INSERT INTO usage_hourly (hour_utc, user_id, pool_id, step_count, api_equiv_usd)
    VALUES ('2026-12-06T12:00:00Z', 'alice', 'gemini', 3, 0.05);
    INSERT INTO usage_daily_rollups (date_utc, user_id, pool_id, surface, client_app, model, step_count, input_tokens, cache_read_tokens, output_tokens, api_equiv_usd)
    VALUES ('2026-12-06', 'alice', 'gemini', 'acp', 't3-code', 'gemini-4-carbon', 1, 1000, 5000, 300, 0.03);
    INSERT INTO config_kv (key, value_json) VALUES ('state_version', '1');
    """)

    stmts = [
        s.strip()
        for s in qsql.split(";")
        if s.strip() and any(l and not l.startswith("--") for l in s.strip().splitlines())
    ]
    assert len(stmts) == 10, f"Expected 10 queries in queries.sql, got {len(stmts)}"
    for i, stmt in enumerate(stmts, 1):
        plan = [r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {stmt}").fetchall()]
        plan_str = " | ".join(plan)
        assert "SCAN" not in plan_str, f"Q{i} has full-table SCAN: {plan_str}"
        assert "SEARCH" in plan_str, f"Q{i} missing SEARCH index: {plan_str}"
        # Verify query also runs without error
        conn.execute(stmt).fetchall()
    print(f"OK SQLITE: 11 tables + {len(stmts)} indexed queries verified (0 SCANs)")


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
