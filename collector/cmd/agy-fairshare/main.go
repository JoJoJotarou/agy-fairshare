package main

import (
	"os"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/cli"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// Version can be overridden via -ldflags "-X main.Version=x.y.z".
var Version = model.DefaultAgentVersion

func main() {
	cli.Version = Version
	os.Exit(cli.RunWithStdin(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
