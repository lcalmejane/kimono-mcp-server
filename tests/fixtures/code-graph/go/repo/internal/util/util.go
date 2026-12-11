package util

// Helper returns its input.
func Helper(value string) string {
	return value
}

type Box struct {
	Value string
}

func (b Box) Get() string {
	return b.Value
}
