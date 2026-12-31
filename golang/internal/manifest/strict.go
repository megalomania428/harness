// Package manifest walks YAML strictly to name the field that is wrong.
package manifest

import (
	"fmt"
	"reflect"
	"strings"

	"gopkg.in/yaml.v3"
)

func validateNode(node *yaml.Node, typ reflect.Type, key string) error {
	for typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	if node.Kind == yaml.AliasNode {
		return fmt.Errorf("%s: aliases are not supported", key)
	}
	switch typ.Kind() {
	case reflect.Struct:
		if node.Kind != yaml.MappingNode || node.ShortTag() != "!!map" {
			return fmt.Errorf("%s: expected mapping", key)
		}
		return validateMapping(node, typ, key)
	case reflect.Slice:
		if node.Kind != yaml.SequenceNode || node.ShortTag() != "!!seq" {
			return fmt.Errorf("%s: expected list", key)
		}
		for i, child := range node.Content {
			if err := validateNode(child, typ.Elem(), fmt.Sprintf("%s[%d]", key, i)); err != nil {
				return err
			}
		}
	case reflect.String, reflect.Int, reflect.Bool:
		tag := "!!" + typ.Kind().String()
		if typ.Kind() == reflect.String {
			tag = "!!str" // YAML abbreviates the string tag, unlike reflect.
		}
		if node.Kind != yaml.ScalarNode || node.ShortTag() != tag ||
			strings.TrimSpace(node.Value) == "" {
			return fmt.Errorf("%s: expected nonempty %s", key, typ.Kind())
		}
		if typ.Kind() == reflect.Int {
			var value int
			if err := node.Decode(&value); err != nil {
				return fmt.Errorf("%s: %w", key, err)
			}
		}
	default:
		return fmt.Errorf("%s: unsupported schema type %v", key, typ)
	}
	return nil
}

func validateMapping(node *yaml.Node, typ reflect.Type, key string) error {
	seen := make(map[string]bool)
	for i := 0; i < len(node.Content); i += 2 {
		item := node.Content[i]
		if item.Kind != yaml.ScalarNode || item.ShortTag() != "!!str" {
			return fmt.Errorf("%s.%s: expected string key, no merge keys", key, item.Value)
		}
		child := key + "." + item.Value
		if seen[item.Value] {
			return fmt.Errorf("%s: repeated key", child)
		}
		seen[item.Value] = true
		field := yamlField(typ, item.Value)
		if field == nil {
			return fmt.Errorf("%s: unknown field", child)
		}
		if err := validateNode(node.Content[i+1], field, child); err != nil {
			return err
		}
	}
	return nil
}

func yamlField(typ reflect.Type, name string) reflect.Type {
	for i := 0; i < typ.NumField(); i++ {
		field := typ.Field(i)
		tag := field.Tag.Get("yaml")
		switch tag {
		case ",inline":
			if nested := yamlField(field.Type, name); nested != nil {
				return nested
			}
		case "":
			if strings.ToLower(field.Name) == name {
				return field.Type
			}
		default:
			if tag == name {
				return field.Type
			}
		}
	}
	return nil
}
