import AppKit
let folder = CommandLine.arguments[1]
// Use the same vector master as the sidebar and favicon.
guard let logo = NSImage(contentsOfFile: "web/icon.svg") else {
    fatalError("Cannot load web/icon.svg")
}
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)!
        let p = CGFloat(pixels)
        // Leave space around the artwork for the macOS icon grid.
        let inset = (p * 0.1).rounded()
        let bounds = NSRect(x: 0, y: 0, width: p, height: p)
        NSGraphicsContext.current?.imageInterpolation = .high
        logo.draw(in: bounds.insetBy(dx: inset, dy: inset))
        NSGraphicsContext.restoreGraphicsState()
        let suffix = scale == 2 ? "@2x" : ""
        try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: folder + "/icon_\(size)x\(size)\(suffix).png"))
    }
}
