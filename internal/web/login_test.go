package web

import (
	"net/http"
	"regexp"
	"strings"
	"testing"
)

func languageRules(t *testing.T) string {
	t.Helper()
	body, err := staticFiles.ReadFile("static/shared/lang.mjs")
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func TestLoginScriptHoldsTheLanguageRules(t *testing.T) {
	lines := strings.Split(languageRules(t), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimPrefix(line, "export ")
	}
	before, after, ok := strings.Cut(loginScriptGlue, "/* lang.mjs */")
	if !ok {
		t.Fatal("loginscript.js has no place for the rules")
	}
	if got, want := LoginScript(), before+strings.Join(lines, "\n")+after; got != want {
		t.Errorf("LoginScript():\n%s\nwant:\n%s", got, want)
	}
}

// What it takes for the text of lang.mjs to be part of a classic inline script.
func TestLanguageRulesCanBeInlined(t *testing.T) {
	rules := languageRules(t)
	if regexp.MustCompile(`\bimport\b`).MatchString(rules) {
		t.Error("lang.mjs imports, which a classic script cannot")
	}
	declaration := regexp.MustCompile(`^export (function|const) `)
	for _, line := range strings.Split(rules, "\n") {
		if regexp.MustCompile(`\bexport\b`).MatchString(line) && !declaration.MatchString(line) {
			t.Errorf("lang.mjs has an export that dropping the keyword does not remove: %q", line)
		}
	}

	script := LoginScript()
	if m := regexp.MustCompile(`(?m)^\s*(export|import)\b.*`).FindString(script); m != "" {
		t.Errorf("the script holds module syntax: %q", m)
	}
	// Either would end, or change the reading of, the element that holds it.
	for _, bad := range []string{"</script", "<!--"} {
		if strings.Contains(strings.ToLower(script), bad) {
			t.Errorf("the script holds %q", bad)
		}
	}
}

func TestNoSiteServesTheLoginScript(t *testing.T) {
	for name := range files {
		if strings.Contains(name, "loginscript") {
			t.Errorf("%s is among the served files", name)
		}
	}
	for _, c := range siteCases() {
		for _, url := range []string{
			c.mount + "/loginscript.js",
			c.versioned("loginscript.js"),
			c.versioned("admin/loginscript.js"),
			c.versioned("shared/loginscript.js"),
			c.versioned("../loginscript.js"),
		} {
			if rec := do(c.handler, http.MethodGet, url); rec.Code != http.StatusNotFound {
				t.Errorf("GET %s: got %d, want 404", url, rec.Code)
			}
		}
	}
}
