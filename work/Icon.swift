import AppKit
import Foundation
for base in [16,32,128,256,512] {
    for zoom in [1,2] {
        let n=base*zoom
        let bmp=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
        let context=NSGraphicsContext(bitmapImageRep:bmp)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current=context
        let g=context.cgContext
        g.scaleBy(x:CGFloat(n)/1024,y:CGFloat(n)/1024)
        func color(_ v:Int)->NSColor { NSColor(srgbRed:CGFloat((v>>16)&255)/255, green:CGFloat((v>>8)&255)/255, blue:CGFloat(v&255)/255, alpha:1) }
        let tile=NSBezierPath(roundedRect:NSRect(x:78,y:78,width:868,height:868),xRadius:192,yRadius:192)
        g.saveGState()
        g.setShadow(offset: .init(width:0,height:-13), blur:25,color:NSColor.black.withAlphaComponent(0.26).cgColor)
        color(0x101419).setFill();tile.fill()
        g.restoreGState()
        NSGradient(starting:color(0x263b45),ending:color(0x10141b))!.draw(in:tile, angle:-65)
        tile.lineWidth=5;color(0x375058).setStroke();tile.stroke()
        func arrow(_ y:CGFloat,_ hue:Int){
            let path=NSBezierPath()
            path.lineWidth=68;path.lineJoinStyle = .round;path.lineCapStyle = .round
            path.move(to:.init(x:268,y:y));path.line(to:.init(x:756,y:y));path.line(to:.init(x:638,y:y+118))
            path.move(to:.init(x:756,y:y));path.line(to:.init(x:638,y:y-118))
            color(hue).setStroke();path.stroke()
        }
        arrow(656,0x87f0c4)
        g.translateBy(x:1024,y:1024);g.rotate(by:.pi)
        arrow(656,0x73c7eb)
        context.flushGraphics()
        NSGraphicsContext.restoreGraphicsState()
        let suffix=zoom==2 ? "@2x" : ""
        let dest=URL(fileURLWithPath:"work/Clip.iconset/icon_\(base)x\(base)\(suffix).png")
        try bmp.representation(using:.png,properties:[:])!.write(to:dest)
    }
}
