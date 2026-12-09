import rhino3dm as r
f = r.File3dm(); f.Settings.ModelUnitSystem = r.UnitSystem.Meters
def layer(name, rgb, visible=True, parent=None):
    L = r.Layer(); L.Name = name; L.Color = (*rgb, 255); L.IsVisible = visible
    if parent is not None: L.ParentLayerId = f.Layers[parent].Id
    f.Layers.Add(L)
    return len(f.Layers) - 1
lA = layer("SLABS", (200,180,150))
lB = layer("WALLS", (220,220,220))
lC = layer("FURNITURE", (90,90,90), visible=False)        # layer off
lP = layer("CONTEXT", (150,150,150), visible=False)       # parent off
lCh = layer("Trees", (40,160,40), True, parent=lP)       # child on, parent off
def box(x0,y0,z0,x1,y1,z1):
    m = r.Mesh()
    for v in [(x0,y0,z0),(x1,y0,z0),(x1,y1,z0),(x0,y1,z0),(x0,y0,z1),(x1,y0,z1),(x1,y1,z1),(x0,y1,z1)]: m.Vertices.Add(*v)
    for q in [(0,3,2,1),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)]: m.Faces.AddFace(*q)
    return m
def add(m, li, visible=True):
    a = r.ObjectAttributes(); a.LayerIndex = li; a.Visible = visible; f.Objects.AddMesh(m, a)
add(box(0,0,-0.3,10,10,0), lA); add(box(0,0,3,10,10,3.3), lA); add(box(0,0,0,10,0.2,3), lB)
add(box(5,5,0,6,6,1), lB, visible=False)     # hidden object on a visible layer
add(box(2,2,0,3,3,1), lC); add(box(20,0,0,25,5,10), lP); add(box(-5,-5,0,-4,-4,6), lCh)
f.Write("test/vis.3dm", 7); print("ok")
