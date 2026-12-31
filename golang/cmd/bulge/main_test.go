package main

import (
	"context"
	"testing"
)

func Test_run(t *testing.T) {
	type args struct {
		ctx  context.Context
		args []string
	}
	tests := []struct {
		name string
		args args
		want int
	}{
		{"help", args{context.Background(), []string{"help"}}, 0},
		{"unknown command", args{context.Background(), []string{"bogus"}}, 2},
		{"extra argument", args{context.Background(), []string{"check", "extra"}}, 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := run(tt.args.ctx, tt.args.args); got != tt.want {
				t.Errorf("run() = %v, want %v", got, tt.want)
			}
		})
	}
}
