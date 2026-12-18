package main

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
)

const iconSize = 22

var (
	strokeColor = color.NRGBA{0xE6, 0xE6, 0xE6, 0xFF}
	dotColor    = color.NRGBA{0x3F, 0xB9, 0x50, 0xFF}
	dotEdge     = color.NRGBA{0x0D, 0x11, 0x17, 0xFF}
)

func fillRect(img *image.NRGBA, x0, y0, x1, y1 int, c color.Color) {
	draw.Draw(img, image.Rect(x0, y0, x1, y1), image.NewUniform(c), image.Point{}, draw.Src)
}

func fillCircle(img *image.NRGBA, cx, cy, r int, c color.Color) {
	for y := cy - r; y <= cy+r; y++ {
		for x := cx - r; x <= cx+r; x++ {
			dx, dy := x-cx, y-cy
			if dx*dx+dy*dy <= r*r {
				img.Set(x, y, c)
			}
		}
	}
}

// drawIcon draws the monitor of the view icon, scale times the 22 px grid,
// in stroke; with dot, a green dot sits on its top right corner, like the
// unread dot of a session.
func drawIcon(scale int, stroke color.Color, dot bool) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, iconSize*scale, iconSize*scale))
	rect := func(x0, y0, x1, y1 int, c color.Color) {
		fillRect(img, x0*scale, y0*scale, x1*scale, y1*scale, c)
	}
	// screen: outer 2 px frame
	rect(2, 4, 20, 16, stroke)
	rect(4, 6, 18, 14, color.Transparent)
	// two text lines
	rect(6, 8, 11, 9, stroke)
	rect(6, 11, 14, 12, stroke)
	// stand
	rect(10, 16, 12, 19, stroke)
	rect(6, 19, 16, 21, stroke)
	if dot {
		fillCircle(img, 17*scale, 5*scale, 5*scale, dotEdge)
		fillCircle(img, 17*scale, 5*scale, 4*scale, dotColor)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

// iconPNG is the icon of a tray that shows it as drawn: light strokes for a
// dark panel, with the dot while sessions wait.
func iconPNG(dot bool) []byte {
	return drawIcon(1, strokeColor, dot)
}

// templateIconPNG is the icon as a macOS template image: black on
// transparent, of which the system uses only the shape. It is drawn at twice
// the size, for a display with two pixels to a point.
func templateIconPNG() []byte {
	return drawIcon(2, color.Black, false)
}
