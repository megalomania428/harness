package manifest

import "testing"

func TestPackage_MatchShared(t *testing.T) {
	type fields struct {
		Shared []string
	}
	type args struct {
		file string
	}
	glob := fields{[]string{"docs/**/config?.yaml"}}
	literal := fields{[]string{"common"}}
	tests := []struct {
		name   string
		fields fields
		args   args
		want   bool
	}{
		{"zero directories", glob, args{"docs/config1.yaml"}, true},
		{"nested directories", glob, args{"docs/x/y/config1.yaml"}, true},
		{"rooted", glob, args{"other/docs/config1.yaml"}, false},
		{"literal directory", literal, args{"common/file"}, true},
		{"literal is not a prefix", literal, args{"commoner/file"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := Package{Shared: tt.fields.Shared}
			if got := p.MatchShared(tt.args.file); got != tt.want {
				t.Errorf("Package.MatchShared() = %v, want %v", got, tt.want)
			}
		})
	}
}
