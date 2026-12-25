; Read-only Virtuoso OA layout dump for the 3D viewer (TSV v5).
; Inputs are environment variables:
;   VL3D_LIB, VL3D_CELLS, VL3D_VIEW, VL3D_OUT_DIR, VL3D_RECORD_LIMIT
; Every master cellview (also a parameterized variant, also the generated master of a native via) is
; written once, in its own coordinates, followed by the instances and vias placed in it. The converter
; (tools/convert_layout_tsv.py) puts the hierarchy together, applies the depth and shape limits and
; knows what they leave out. A layout with a hundred thousand via cuts is a few thousand records here,
; so the time in Virtuoso is mostly its start.
; Records, tab-separated; coordinates are integers in database units, widths
; and extensions too (or halves):
;   MASTER id lib cell view            the records up to the next MASTER belong to it
;   SHAPE  type layer purpose width bbox points net label sourceType sourceWidth pathStyle beginStyle endStyle beginExt endExt
;   PIN    terminal pin direction net layer purpose bbox points
;   VIA    master x y orient net
;   INST   name master lib cell view x y orient mag bbox
;   TERM   parentNet childFormalNet terminal      of the INST before it
; SOURCE, TECHLAYER and VIADEF carry device categories, layer materials and via endpoints as in v4.

procedure(vl3dEnv(name fallback)
  let((value)
    value = getShellEnvVar(name)
    if(value == nil || value == "" then fallback else value)
  )
)

; A length or coordinate as an integer in database units.
procedure(vl3dDbu(value)
  round((value || 0) * vl3dDbuPerUu)
)

; A width or extension: half of an odd width is not a whole number of units.
procedure(vl3dLength(value)
  sprintf(nil "%.10g" round(2.0 * (value || 0) * vl3dDbuPerUu) / 2.0)
)

procedure(vl3dBBoxString(bb)
  if(bb then
    sprintf(nil "%d,%d,%d,%d" vl3dDbu(caar(bb)) vl3dDbu(cadar(bb)) vl3dDbu(caadr(bb)) vl3dDbu(cadr(cadr(bb))))
  else
    ""
  )
)

procedure(vl3dSafe(value fallback)
  if(value == nil then fallback else value)
)

; Text without tabs and line breaks. Names repeat a lot: every one is looked at once.
procedure(vl3dTsvText(value fallback)
  let((text clean)
    text = vl3dSafe(value fallback)
    unless(stringp(text)
      text = sprintf(nil "%L" text)
    )
    clean = vl3dTextCache[text]
    unless(clean
      clean = text
      foreach(control list(sprintf(nil "\t") sprintf(nil "\n") sprintf(nil "\r"))
        while(rexMatchp(control clean)
          clean = rexReplace(clean " " 0)
        )
      )
      vl3dTextCache[text] = clean
    )
    clean
  )
)

procedure(vl3dValidOaName(value)
  stringp(value) && rexMatchp("^[A-Za-z0-9_.$:+-]+$" value)
)

procedure(vl3dTechLibraryName(cv)
  let((libObject techFile techName)
    techName = ""
    when(cv
      libObject = ddGetObj(cv~>libName)
      when(libObject
        techFile = car(errset(techGetTechFile(libObject) nil))
        when(techFile
          techName = vl3dSafe(techFile~>libName "")
        )
      )
    )
    techName
  )
)

; Bounds the size of the dump itself; the limits of the picture are the converter's.
procedure(vl3dReserveRecord()
  if(vl3dRecordCount >= vl3dRecordLimit then
    vl3dTruncated = t
    vl3dStopWalk = t
    nil
  else
    vl3dRecordCount = vl3dRecordCount + 1
    t
  )
)

procedure(vl3dShapeLayer(shape)
  let((layer lpp)
    layer = shape~>layerName
    lpp = shape~>lpp
    if(layer == nil && listp(lpp) then layer = car(lpp))
    vl3dSafe(layer "unknown")
  )
)

procedure(vl3dShapePurpose(shape)
  let((purpose lpp)
    purpose = shape~>purpose
    if(purpose == nil then purpose = shape~>purposeName)
    lpp = shape~>lpp
    if(purpose == nil && listp(lpp) then purpose = cadr(lpp))
    vl3dSafe(purpose "drawing")
  )
)

procedure(vl3dPointsString(points)
  buildString(
    foreach(mapcar pt points sprintf(nil "%d,%d" vl3dDbu(car(pt)) vl3dDbu(cadr(pt))))
    ";")
)

procedure(vl3dRectPointsFromBBox(bb)
  if(bb then
    list(car(bb) list(caadr(bb) cadar(bb)) cadr(bb) list(caar(bb) cadr(cadr(bb))))
  else
    nil
  )
)

procedure(vl3dShapePoints(shape)
  let((objType points)
    objType = shape~>objType
    points = nil
    cond(
      ((equal objType "pathSeg")
        unless(shape~>boundary
          error("VL3D pathSeg has no exact OA boundary")
        )
        points = shape~>boundary)
      ((equal objType "rect")
        points = vl3dRectPointsFromBBox(shape~>bBox))
      ((shape~>points)
        points = shape~>points)
      ((shape~>bBox)
        points = vl3dRectPointsFromBBox(shape~>bBox))
    )
    if(points then vl3dPointsString(points) else "")
  )
)

procedure(vl3dShapeLabel(shape)
  let((label)
    label = ""
    when(member(shape~>objType list("label" "textDisplay"))
      label = shape~>theLabel
    )
    vl3dSafe(label "")
  )
)

procedure(vl3dEmitShape(out shape)
  let((objType purpose width netName sourceType sourceWidth pathStyle beginStyle endStyle beginExt endExt)
    when(vl3dReserveRecord()
      objType = vl3dSafe(shape~>objType "shape")
      purpose = vl3dShapePurpose(shape)
      sourceType = objType
      sourceWidth = vl3dSafe(shape~>width 0)
      width = sourceWidth
      pathStyle = ""
      beginStyle = ""
      endStyle = ""
      beginExt = 0.0
      endExt = 0.0
      when(member(objType list("path" "pathSeg"))
        pathStyle = vl3dSafe(shape~>pathStyle "truncate")
        beginStyle = vl3dSafe(shape~>beginStyle pathStyle)
        endStyle = vl3dSafe(shape~>endStyle pathStyle)
        beginExt = vl3dSafe(shape~>beginExt 0)
        endExt = vl3dSafe(shape~>endExt 0)
        when(beginStyle == "extend" beginExt = sourceWidth / 2.0)
        when(endStyle == "extend" endExt = sourceWidth / 2.0)
      )
      when(objType == "pathSeg"
        objType = "polygon"
        width = 0.0
      )
      netName = if(shape~>net then vl3dSafe(shape~>net~>name "") else "")
      fprintf(out "SHAPE\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n"
        vl3dTsvText(objType "shape") vl3dTsvText(vl3dShapeLayer(shape) "unknown")
        vl3dTsvText(purpose "drawing") vl3dLength(width) vl3dBBoxString(shape~>bBox) vl3dShapePoints(shape)
        vl3dTsvText(netName "") vl3dTsvText(vl3dShapeLabel(shape) "")
        vl3dTsvText(sourceType "") vl3dLength(sourceWidth) vl3dTsvText(pathStyle "")
        vl3dTsvText(beginStyle "") vl3dTsvText(endStyle "") vl3dLength(beginExt) vl3dLength(endExt))
    )
  )
)

procedure(vl3dEmitPins(out cv)
  prog((terminalName direction netName)
    foreach(term cv~>terminals
      terminalName = vl3dSafe(term~>name "")
      direction = vl3dSafe(term~>direction "unknown")
      netName = if(term~>net then vl3dSafe(term~>net~>name "") else "")
      foreach(pin term~>pins
        foreach(fig pin~>figs
          unless(vl3dReserveRecord() return(nil))
          fprintf(out "PIN\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n"
            vl3dTsvText(terminalName "") vl3dTsvText(terminalName "")
            vl3dTsvText(direction "unknown") vl3dTsvText(netName "")
            vl3dTsvText(vl3dShapeLayer(fig) "unknown") vl3dTsvText(vl3dShapePurpose(fig) "pin")
            vl3dBBoxString(fig~>bBox) vl3dShapePoints(fig))
        )
      )
    )
  )
)

; Number of a master in this dump. The first request puts it in the queue of masters to write.
procedure(vl3dMasterId(cv)
  let((id)
    id = vl3dMasterIds[cv]
    unless(id
      vl3dMasterCount = vl3dMasterCount + 1
      id = vl3dMasterCount
      vl3dMasterIds[cv] = id
      vl3dMasterQueue = tconc(vl3dMasterQueue cv)
    )
    id
  )
)

procedure(vl3dEmitInstance(out inst)
  prog((master xform)
    unless(vl3dReserveRecord() return(nil))
    master = inst~>master
    xform = inst~>transform
    fprintf(out "INST\t%s\t%d\t%s\t%s\t%s\t%d\t%d\t%s\t%g\t%s\n"
      vl3dTsvText(inst~>name "inst") if(master then vl3dMasterId(master) else 0)
      vl3dTsvText(if(master then master~>libName else nil) "unknown")
      vl3dTsvText(if(master then master~>cellName else nil) "unknown")
      vl3dTsvText(if(master then master~>viewName else nil) "unknown")
      vl3dDbu(caar(xform)) vl3dDbu(cadar(xform)) vl3dSafe(cadr(xform) "R0") float(vl3dSafe(caddr(xform) 1.0))
      vl3dBBoxString(inst~>bBox))
    when(master vl3dEmitSource(out master))
    vl3dEmitConnections(out inst)
  )
)

procedure(vl3dEmitConnections(out inst)
  prog((terminalName parentNet childFormalNet formalTerm)
    foreach(instTerm inst~>instTerms
      unless(vl3dReserveRecord() return(nil))
      formalTerm = instTerm~>term
      terminalName = vl3dSafe(instTerm~>name "")
      if(terminalName == "" && formalTerm then
        terminalName = vl3dSafe(formalTerm~>name "")
      )
      parentNet = if(instTerm~>net then vl3dSafe(instTerm~>net~>name "") else "")
      childFormalNet = if(formalTerm && formalTerm~>net then vl3dSafe(formalTerm~>net~>name "") else "")
      fprintf(out "TERM\t%s\t%s\t%s\n"
        vl3dTsvText(parentNet "") vl3dTsvText(childFormalNet "") vl3dTsvText(terminalName ""))
    )
  )
)

; Category membership is PDK-authored device evidence. Never classify devices
; by their instance/cell spelling. Multiple incompatible categories stay unknown.
procedure(vl3dCategoryKind(name)
  let((key)
    key = lowerCase(name)
    cond(
      (member(key list("resistors" "rf_resistors")) "resistor")
      (member(key list("inductors" "rf_inductors")) "inductor")
      (member(key list("mosfets" "rf_mosfets")) "mos")
      (member(key list("capacitors" "rf_capacitors" "varactors")) "capacitor")
      ((key == "diodes") "diode")
      ((key == "bipolars") "bipolar")
      (t nil)
    )
  )
)

procedure(vl3dReadCategory(libObj category kind depth visited)
  prog((catObj members key entry)
    when(depth > 8 || member(category visited) return(nil))
    catObj = car(errset(ddCatOpen(libObj category "r") nil))
    when(catObj
      members = car(errset(ddCatGetCatMembers(catObj) nil))
      ddCatClose(catObj)
      foreach(item members
        cond(
          ((cadr(item) == "category")
            vl3dReadCategory(libObj car(item) kind depth + 1 cons(category visited)))
          ((cadr(item) == "cell")
            key = strcat(libObj~>name "/" car(item))
            entry = vl3dDeviceCategories[key]
            unless(member(kind entry)
              vl3dDeviceCategories[key] = cons(kind entry)
            ))
        )
      )
    )
  )
)

procedure(vl3dDeviceInfo(cv)
  prog((libObj kinds kind source pcell terminals baseCdf simInfo sim prefix prefixes)
    libObj = ddGetObj(cv~>libName)
    unless(member(cv~>libName vl3dCategoryLibraries)
      vl3dCategoryLibraries = cons(cv~>libName vl3dCategoryLibraries)
      foreach(category car(errset(ddCatGetLibCats(libObj) nil))
        kind = vl3dCategoryKind(category)
        when(kind vl3dReadCategory(libObj category kind 0 nil))
      )
    )
    kinds = vl3dDeviceCategories[strcat(cv~>libName "/" cv~>cellName)]
    pcell = if(cv~>superMaster then t else nil)
    terminals = length(cv~>terminals)
    kind = "module"
    source = "oa-cellview"
    cond(
      ((length(kinds) == 1)
        kind = car(kinds) source = "oa-library-category")
      ((length(kinds) > 1)
        kind = "unknown-device" source = "oa-category-conflict")
      (pcell
        kind = if(terminals >= 2 then "unknown-device" else "geometry")
        source = "oa-pcell-terminals"
        baseCdf = car(errset(cdfGetBaseCellCDF(ddGetObj(cv~>libName cv~>cellName)) nil))
        simInfo = if(baseCdf then baseCdf->simInfo else nil)
        foreach(simName list('auCdl 'auLvs 'spectre)
          sim = if(simInfo then get(simInfo simName) else nil)
          prefix = if(sim then sim->namePrefix else nil)
          when(member(prefix list("R" "L"))
            unless(member(prefix prefixes) prefixes = cons(prefix prefixes))
          )
        )
        when(length(prefixes) == 1
          kind = if(car(prefixes) == "R" then "resistor" else "inductor")
          source = "oa-cdf-primitive-prefix"
        )
        when(length(prefixes) > 1
          kind = "unknown-device" source = "oa-cdf-prefix-conflict"
        ))
    )
    return(list(kind source pcell terminals))
  )
)

procedure(vl3dEmitViaDefinitions(out cv)
  prog((tf libObj techName key cut lower upper)
    libObj = ddGetObj(cv~>libName)
    tf = car(errset(techGetTechFile(libObj) nil))
    when(tf
      techName = vl3dSafe(tf~>libName "")
      unless(member(techName vl3dViaTechKeys)
        vl3dViaTechKeys = cons(techName vl3dViaTechKeys)
        ; Technology material is authoritative even when layer names are unfamiliar.
        ; This metadata stays in the user's local export, never in built-in profiles.
        foreach(layer tf~>layers
          when(vl3dStopWalk return(nil))
          unless(vl3dReserveRecord() return(nil))
          fprintf(out "TECHLAYER\t%s\t%s\t%s\n"
            vl3dTsvText(layer~>name "") vl3dTsvText(layer~>material "unknown")
            vl3dTsvText(techName ""))
        )
        foreach(def tf~>viaDefs
          when(vl3dStopWalk return(nil))
          when(def~>objType == "stdViaDef"
            cut = car(def~>params)
            lower = def~>layer1~>name
            upper = def~>layer2~>name
            when(stringp(cut) && stringp(lower) && stringp(upper)
              key = strcat(techName "/" cut "/" lower "/" upper)
              unless(member(key vl3dViaDefKeys)
                unless(vl3dReserveRecord() return(nil))
                vl3dViaDefKeys = cons(key vl3dViaDefKeys)
                fprintf(out "VIADEF\t%s\t%s\t%s\t%s\t%s\n"
                  vl3dTsvText(cut "") vl3dTsvText(lower "") vl3dTsvText(upper "")
                  vl3dTsvText(techName "") vl3dTsvText(def~>name ""))
              )
            )
          )
        )
      )
    )
  )
)

procedure(vl3dEmitSource(out cv)
  prog((key libName cellName viewName deviceInfo)
    libName = vl3dSafe(cv~>libName "unknown")
    cellName = vl3dSafe(cv~>cellName "unknown")
    viewName = vl3dSafe(cv~>viewName "unknown")
    key = strcat(libName "/" cellName "/" viewName)
    unless(member(key vl3dSourceKeys)
      unless(vl3dReserveRecord()
        return(nil)
      )
      vl3dSourceKeys = cons(key vl3dSourceKeys)
      deviceInfo = vl3dDeviceInfo(cv)
      fprintf(out "SOURCE\t%s\t%s\t%s\t%s\t%s\t%L\t%L\n"
        vl3dTsvText(libName "unknown") vl3dTsvText(cellName "unknown")
        vl3dTsvText(viewName "unknown")
        car(deviceInfo) cadr(deviceInfo) caddr(deviceInfo) cadddr(deviceInfo))
      vl3dEmitViaDefinitions(out cv)
    )
  )
)

; Native OA vias live in cv~>vias, not in cv~>shapes or cv~>instances. The generated master holds the
; cuts and the enclosures; never a bounding box instead of a cut array.
procedure(vl3dEmitNativeVia(out via cv)
  let((header master)
    header = via~>viaHeader
    master = if(header then header~>master else nil)
    unless(master
      error("VL3D native via in %s has no readable generated master geometry" cv~>cellName)
    )
    when(vl3dReserveRecord()
      fprintf(out "VIA\t%d\t%d\t%d\t%s\t%s\n" vl3dMasterId(master)
        vl3dDbu(car(via~>origin)) vl3dDbu(cadr(via~>origin)) vl3dSafe(via~>orient "R0")
        vl3dTsvText(if(via~>net then via~>net~>name else nil) ""))
    )
  )
)

procedure(vl3dEmitMaster(out cv id)
  prog(()
    unless(vl3dReserveRecord() return(nil))
    fprintf(out "MASTER\t%d\t%s\t%s\t%s\n" id vl3dTsvText(cv~>libName "unknown")
      vl3dTsvText(cv~>cellName "unknown") vl3dTsvText(cv~>viewName "unknown"))
    foreach(shape cv~>shapes
      when(vl3dStopWalk return(nil))
      vl3dEmitShape(out shape)
    )
    foreach(via cv~>vias
      when(vl3dStopWalk return(nil))
      vl3dEmitNativeVia(out via cv)
    )
    vl3dEmitPins(out cv)
    foreach(inst cv~>instances
      when(vl3dStopWalk return(nil))
      vl3dEmitInstance(out inst)
    )
  )
)

procedure(vl3dExportCell(libName cellName viewName outDir)
  let((cv out path safeLib safeCell safeView)
    unless(vl3dValidOaName(libName) && vl3dValidOaName(cellName) && vl3dValidOaName(viewName)
      error("VL3D unsafe OA identity")
    )
    safeLib = vl3dTsvText(libName "unknown")
    safeCell = vl3dTsvText(cellName "unknown")
    safeView = vl3dTsvText(viewName "unknown")
    printf("VL3D exporting %s/%s/%s\n" libName cellName viewName)
    cv = dbOpenCellViewByType(libName cellName viewName "" "r")
    if(cv == nil then
      error("VL3D could not open %s/%s/%s read-only" libName cellName viewName)
    )
    path = strcat(outDir "/" safeLib "@" safeCell "@" safeView ".tsv")
    out = outfile(path)
    if(out == nil then
      error("VL3D could not write %s" path)
    )
    vl3dDbuPerUu = float(vl3dSafe(cv~>DBUPerUU 1000))
    vl3dRecordCount = 0
    vl3dMasterCount = 0
    vl3dMasterIds = makeTable('vl3dMasterIds nil)
    vl3dMasterQueue = nil
    vl3dSourceKeys = nil
    vl3dViaTechKeys = nil
    vl3dViaDefKeys = nil
    vl3dCategoryLibraries = nil
    vl3dDeviceCategories = makeTable('vl3dDeviceCategories nil)
    vl3dTruncated = nil
    vl3dStopWalk = nil
    fprintf(out "# vl3d_layout_tsv_v5\n")
    fprintf(out "SCHEMA\t5\n")
    fprintf(out "CELL\t%s\t%s\t%s\t%L\t%s\n" safeLib safeCell safeView vl3dDbuPerUu vl3dBBoxString(cv~>bBox))
    fprintf(out "TECH\t%s\n" vl3dTsvText(vl3dTechLibraryName(cv) ""))
    vl3dEmitSource(out cv)
    vl3dMasterId(cv)
    ; Breadth first: a dump that hits its record limit has the upper levels.
    let((pending id)
      id = 0
      pending = car(vl3dMasterQueue)
      while(pending && !vl3dStopWalk
        id = id + 1
        vl3dEmitMaster(out car(pending) id)
        pending = cdr(pending)
      )
    )
    fprintf(out "STATUS\t%L\t%L\t%L\n" vl3dTruncated vl3dMasterCount vl3dRecordCount)
    fprintf(out "ENDCELL\t%s\t%s\t%s\t%L\n" safeLib safeCell safeView vl3dMasterCount)
    close(out)
    dbClose(cv)
    printf("VL3D wrote %s: %L masters, %L records\n" path vl3dMasterCount vl3dRecordCount)
  )
)

procedure(vl3dMain()
  let((libName viewName outDir)
    libName = vl3dEnv("VL3D_LIB" "")
    viewName = vl3dEnv("VL3D_VIEW" "layout")
    outDir = vl3dEnv("VL3D_OUT_DIR" ".")
    vl3dRecordLimit = atoi(vl3dEnv("VL3D_RECORD_LIMIT" "1000000"))
    vl3dTextCache = makeTable('vl3dTextCache nil)
    foreach(cellName parseString(vl3dEnv("VL3D_CELLS" "TOP") ",")
      vl3dExportCell(libName cellName viewName outDir)
    )
    t
  )
)

if(errset(vl3dMain() t) then
  exit(0)
else
  exit(1)
)
