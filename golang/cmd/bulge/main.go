// Command bulge checks build recipes and prepares their workflow matrices.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	ci "github.com/megalomania428/go-lib-ci"
)

type command struct {
	run  func(context.Context, string) error
	help string
}

var commands = map[string]command{
	"check":  {runCheck, "validate every build recipe"},
	"deps":   {runDeps, "download the dependencies of a package"},
	"matrix": {runMatrix, "select packages and write workflow matrices"},
	"pack":   {runPack, "pack the tarball of a package"},
	"test":   {runTest, "run the steps of one test job"},

	"ensure-release": {runEnsureRelease, "create or update the draft or the release"},
	"fetch":          {runFetch, "download the tarball of a package from the draft"},
	"upload":         {runUpload, "upload the tarball of a package"},
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:])
	cancel()
	os.Exit(code)
}

func run(ctx context.Context, args []string) int {
	if len(args) == 1 {
		switch args[0] {
		case "help", "-h", "--help":
			usage(os.Stdout)
			return 0
		}
		if cmd, ok := commands[args[0]]; ok {
			root, err := ci.CommandOutput(ctx,
				ci.WithCommand("git", "rev-parse", "--show-toplevel"))
			if err == nil {
				if dir, ok := strings.CutSuffix(root, "\r\n"); ok {
					root = dir
				} else {
					root = strings.TrimSuffix(root, "\n")
				}
				err = cmd.run(ctx, root)
			}
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				return 1
			}
			return 0
		}
	}
	usage(os.Stderr)
	return 2
}

func usage(out *os.File) {
	fmt.Fprintln(out, "Usage: bulge <command>")
	names := make([]string, 0, len(commands))
	for name := range commands {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		fmt.Fprintf(out, "  %-14s %s\n", name, commands[name].help)
	}
}
