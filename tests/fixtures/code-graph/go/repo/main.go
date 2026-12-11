package main

import (
	"fmt"

	"example.com/app/internal/util"
)

//go:embed static/index.html
var page string

const template = "templates/base.tmpl"

func main() {
	fmt.Println(util.Helper(page + template))
}
