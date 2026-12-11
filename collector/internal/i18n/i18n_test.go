package i18n

import (
	"regexp"
	"strings"
	"testing"
)

func TestDetectPrecedence(t *testing.T) {
	stubOSLocale := func(t *testing.T, val string) {
		t.Helper()
		prev := detectOSLocaleFunc
		detectOSLocaleFunc = func() string { return val }
		t.Cleanup(func() { detectOSLocaleFunc = prev })
	}

	clearLangEnv := func(t *testing.T) {
		t.Helper()
		t.Setenv("AGY_FAIRSHARE_LANG", "")
		t.Setenv("LC_ALL", "")
		t.Setenv("LC_MESSAGES", "")
		t.Setenv("LANGUAGE", "")
		t.Setenv("LANG", "")
	}

	t.Run("flag overrides env config and locale", func(t *testing.T) {
		stubOSLocale(t, "")
		clearLangEnv(t)
		t.Setenv("AGY_FAIRSHARE_LANG", "en")
		t.Setenv("LC_ALL", "en_US.UTF-8")
		if got := Detect("zh", "en"); got != LangZH {
			t.Fatalf("expected LangZH from flag, got %q", got)
		}
		if got := Detect("en", "zh"); got != LangEN {
			t.Fatalf("expected LangEN from flag, got %q", got)
		}
	})

	t.Run("env overrides config and locale", func(t *testing.T) {
		stubOSLocale(t, "")
		clearLangEnv(t)
		t.Setenv("AGY_FAIRSHARE_LANG", "zh")
		t.Setenv("LC_ALL", "en_US.UTF-8")
		if got := Detect("", "en"); got != LangZH {
			t.Fatalf("expected LangZH from AGY_FAIRSHARE_LANG, got %q", got)
		}
	})

	t.Run("config overrides locale", func(t *testing.T) {
		stubOSLocale(t, "")
		clearLangEnv(t)
		t.Setenv("LC_ALL", "en_US.UTF-8")
		t.Setenv("LANG", "en_US.UTF-8")
		if got := Detect("", "zh"); got != LangZH {
			t.Fatalf("expected LangZH from config, got %q", got)
		}
	})

	t.Run("locale precedence LC_ALL > LC_MESSAGES > LANGUAGE > LANG", func(t *testing.T) {
		stubOSLocale(t, "")
		clearLangEnv(t)
		t.Setenv("LC_ALL", "en_US.UTF-8")
		t.Setenv("LC_MESSAGES", "zh_CN.UTF-8")
		t.Setenv("LANGUAGE", "zh_CN:en_US")
		t.Setenv("LANG", "zh_CN.UTF-8")
		if got := Detect("", ""); got != LangEN {
			t.Fatalf("expected LC_ALL=en_US.UTF-8 to win, got %q", got)
		}

		t.Setenv("LC_ALL", "")
		t.Setenv("LC_MESSAGES", "zh_TW.UTF-8")
		t.Setenv("LANGUAGE", "en_US:zh_CN")
		t.Setenv("LANG", "en_US.UTF-8")
		if got := Detect("", ""); got != LangZH {
			t.Fatalf("expected LC_MESSAGES=zh_TW.UTF-8 to win over LANGUAGE and LANG, got %q", got)
		}

		t.Setenv("LC_MESSAGES", "")
		t.Setenv("LANGUAGE", ":zh_CN.UTF-8:en_US")
		t.Setenv("LANG", "en_US.UTF-8")
		if got := Detect("", ""); got != LangZH {
			t.Fatalf("expected LANGUAGE=:zh_CN.UTF-8:en_US to win over LANG, got %q", got)
		}

		t.Setenv("LANGUAGE", "en_GB:zh_CN")
		t.Setenv("LANG", "zh_CN.UTF-8")
		if got := Detect("", ""); got != LangEN {
			t.Fatalf("expected LANGUAGE=en_GB:zh_CN first entry to win over LANG, got %q", got)
		}

		t.Setenv("LANGUAGE", "")
		t.Setenv("LANG", "ZH_cn.UTF-8")
		if got := Detect("", ""); got != LangZH {
			t.Fatalf("expected case-insensitive LANG=ZH_cn.UTF-8 to resolve LangZH, got %q", got)
		}
	})

	t.Run("neutral POSIX locales fall through to next env or OS locale fallback", func(t *testing.T) {
		stubOSLocale(t, "zh-Hans-US")
		for _, neutral := range []string{"C", "POSIX", "C.UTF-8", "C.utf8", "UTF-8"} {
			clearLangEnv(t)
			t.Setenv("LC_ALL", neutral)
			t.Setenv("LANG", "en_US.UTF-8")
			if got := Detect("", ""); got != LangEN {
				t.Fatalf("expected neutral LC_ALL=%q to fall through to LANG=en_US.UTF-8, got %q", neutral, got)
			}

			clearLangEnv(t)
			t.Setenv("LANG", neutral)
			if got := Detect("", ""); got != LangZH {
				t.Fatalf("expected neutral LANG=%q to fall through to OS locale zh-Hans-US, got %q", neutral, got)
			}
		}

		// Explicit non-neutral env overrides OS locale fallback.
		clearLangEnv(t)
		t.Setenv("LANG", "en_US.UTF-8")
		if got := Detect("", ""); got != LangEN {
			t.Fatalf("expected explicit LANG=en_US.UTF-8 to override OS locale, got %q", got)
		}
	})

	t.Run("fallback to LangEN when nothing set or non-zh", func(t *testing.T) {
		stubOSLocale(t, "")
		clearLangEnv(t)
		if got := Detect("", ""); got != LangEN {
			t.Fatalf("expected fallback LangEN, got %q", got)
		}
		t.Setenv("LANG", "C.UTF-8")
		if got := Detect("", ""); got != LangEN {
			t.Fatalf("expected C.UTF-8 fallback LangEN, got %q", got)
		}
	})
}

func TestParseAppleLanguages(t *testing.T) {
	raw := "(\n    \"zh-Hans-US\",\n    \"en-US\"\n)\n"
	if got := parseAppleLanguages(raw); got != "zh-Hans-US" {
		t.Fatalf("expected zh-Hans-US, got %q", got)
	}
	if got := parseAppleLanguages(`("en-US", "zh-Hans-US")`); got != "en-US" {
		t.Fatalf("expected en-US, got %q", got)
	}
	if got := parseAppleLanguages("(\n)"); got != "" {
		t.Fatalf("expected empty string, got %q", got)
	}
}

func TestParseFlagLang(t *testing.T) {
	if got, err := ParseFlagLang("zh"); err != nil || got != LangZH {
		t.Fatalf("expected zh, got (%q, %v)", got, err)
	}
	if got, err := ParseFlagLang(" EN "); err != nil || got != LangEN {
		t.Fatalf("expected en, got (%q, %v)", got, err)
	}
	if _, err := ParseFlagLang("fr"); err == nil {
		t.Fatalf("expected error for invalid --lang fr")
	}
	if _, err := ParseFlagLang(""); err == nil {
		t.Fatalf("expected error for empty --lang")
	}
}

var fmtVerbRe = regexp.MustCompile(`%(?:[-+# 0]*\*?(?:\d+|\[\d+\])?(?:\.(?:\d+|\*)?)?[vTtbcdoqxXUbeEfFgGsp])`)

func extractFormatVerbs(s string) []string {
	// Strip escaped literal %% first so they don't count as format arguments.
	stripped := strings.ReplaceAll(s, "%%", "")
	return fmtVerbRe.FindAllString(stripped, -1)
}

func TestCatalogKeyAndVerbParity(t *testing.T) {
	enTable := catalog[LangEN]
	zhTable := catalog[LangZH]
	if len(enTable) == 0 || len(zhTable) == 0 {
		t.Fatalf("catalog must not be empty (en=%d zh=%d)", len(enTable), len(zhTable))
	}

	for k, enVal := range enTable {
		zhVal, ok := zhTable[k]
		if !ok {
			t.Errorf("key %q exists in en catalog but missing from zh catalog", k)
			continue
		}
		if strings.TrimSpace(enVal) == "" {
			t.Errorf("key %q has empty en translation", k)
		}
		if strings.TrimSpace(zhVal) == "" {
			t.Errorf("key %q has empty zh translation", k)
		}
		enVerbs := extractFormatVerbs(enVal)
		zhVerbs := extractFormatVerbs(zhVal)
		if len(enVerbs) != len(zhVerbs) {
			t.Errorf("key %q format verb count mismatch: en=%v vs zh=%v", k, enVerbs, zhVerbs)
			continue
		}
		for i := range enVerbs {
			if enVerbs[i] != zhVerbs[i] {
				t.Errorf("key %q format verb[%d] mismatch: en=%v vs zh=%v", k, i, enVerbs, zhVerbs)
			}
		}
	}

	for k := range zhTable {
		if _, ok := enTable[k]; !ok {
			t.Errorf("key %q exists in zh catalog but missing from en catalog", k)
		}
	}
}
