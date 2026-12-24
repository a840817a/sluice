package web

import (
	_ "embed"
	"regexp"
	"strings"
	"sync"
)

// The login page's script is not under static/: no site serves or preloads it.
// The page carries it inline, because it has to run before the page is first
// shown and must not add a request to what is reachable before login.
//
//go:embed loginscript.js
var loginScriptGlue string

const (
	// rulesMarker is where loginscript.js takes the rules of lang.mjs.
	rulesMarker = "/* lang.mjs */"
	rulesFile   = "static/" + sharedDir + "lang.mjs"
)

// exportKeyword is the keyword at the start of a module's declaration, which a
// classic script cannot hold: LoginScript leaves it out.
var exportKeyword = regexp.MustCompile(`(?m)^export `)

var loginScript = sync.OnceValue(func() string {
	rules, err := staticFiles.ReadFile(rulesFile)
	if err != nil {
		panic("web: reading the language rules failed: " + err.Error())
	}
	return strings.Replace(loginScriptGlue, rulesMarker, exportKeyword.ReplaceAllString(string(rules), ""), 1)
})

// LoginScript is the source of the login page's script: a function expression
// that takes the page's words, with the language rules of lang.mjs inside it.
func LoginScript() string { return loginScript() }
