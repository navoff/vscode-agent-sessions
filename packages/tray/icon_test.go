package main

import (
	"bytes"
	"image/png"
	"testing"
)

func TestIconPNG(t *testing.T) {
	plain, err := png.Decode(bytes.NewReader(iconPNG(false)))
	if err != nil {
		t.Fatal(err)
	}
	if b := plain.Bounds(); b.Dx() != iconSize || b.Dy() != iconSize {
		t.Fatalf("size %v", b)
	}
	if bytes.Equal(iconPNG(false), iconPNG(true)) {
		t.Fatal("the dot changes nothing")
	}
}

// A template image carries only a shape: macOS takes its alpha and paints
// the colour itself, so anything but opaque black would show as a blot.
func TestTemplateIconIsBlackOnTransparent(t *testing.T) {
	img, err := png.Decode(bytes.NewReader(templateIconPNG()))
	if err != nil {
		t.Fatal(err)
	}
	b := img.Bounds()
	if b.Dx() != 2*iconSize || b.Dy() != 2*iconSize {
		t.Fatalf("size %v", b)
	}
	drawn := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, a := img.At(x, y).RGBA()
			switch {
			case a == 0:
			case a == 0xffff && r == 0 && g == 0 && bl == 0:
				drawn++
			default:
				t.Fatalf("pixel %d,%d is %v", x, y, img.At(x, y))
			}
		}
	}
	if drawn == 0 {
		t.Fatal("nothing drawn")
	}
}

// The template icon is the plain one at twice the size.
func TestTemplateIconMatchesThePlainShape(t *testing.T) {
	small, _ := png.Decode(bytes.NewReader(iconPNG(false)))
	large, _ := png.Decode(bytes.NewReader(templateIconPNG()))
	for y := 0; y < iconSize; y++ {
		for x := 0; x < iconSize; x++ {
			_, _, _, sa := small.At(x, y).RGBA()
			for _, d := range [][2]int{{0, 0}, {1, 0}, {0, 1}, {1, 1}} {
				if _, _, _, la := large.At(2*x+d[0], 2*y+d[1]).RGBA(); (sa == 0) != (la == 0) {
					t.Fatalf("shape differs at %d,%d", x, y)
				}
			}
		}
	}
}
