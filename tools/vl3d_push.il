; Sends a layout from your own Virtuoso to an open VL3D viewer, saved or not. Reads cellviews only.
;
;   load("VL3D/tools/vl3d_push.il")       in the CIW or in .cdsinit; VL3D is the installation directory
;   vl3dPush()                            the layout of the current window
;   vl3dPushSetup(?key "Ctrl<Key>F9")     a key for it in the layout editor
;   vl3dPushSetup(?afterSave t)           and by itself whenever a cell of the pushed layout is saved
;
; The first push describes the whole layout and takes a while; the next ones only the cells you have edited.
; It writes into the data directory of the viewer (`vl3d web`, or ?dataDir), where an open page looks for
; changes. The other settings of vl3dPushSetup: ?cdsLib, ?profile, ?python.

vl3dPushTools = car(errset(simplifyFilename(strcat(or(car(errset(get_filename(piport))) "") "/..")) nil))

unless(boundp('vl3dPushState)
  vl3dPushState = ncons('vl3dPushState)
  vl3dPushState->python = "python3"
  vl3dPushState->dataDir = strcat(or(getShellEnvVar("VL3D_CACHE_DIR")
    strcat(or(getShellEnvVar("XDG_CACHE_HOME") strcat(getShellEnvVar("HOME") "/.cache")) "/vl3d")) "/data")
  vl3dPushState->cdsLib = strcat(getWorkingDir() "/cds.lib")
)
vl3dPushState->tools = vl3dPushTools
load(strcat(vl3dPushTools "/oa_dump.il"))

procedure(vl3dPushSetup(@key dataDir cdsLib profile python key (afterSave 'asBefore))
  when(dataDir vl3dPushState->dataDir = simplifyFilename(dataDir))
  when(cdsLib vl3dPushState->cdsLib = simplifyFilename(cdsLib))
  when(profile vl3dPushState->profile = simplifyFilename(profile))
  when(python vl3dPushState->python = python)
  when(key hiSetBindKey("Layout" key "vl3dPush()"))
  unless(afterSave == 'asBefore
    when(vl3dPushState->afterSave dbUnregPostSaveTrigger('vl3dPushSaved) vl3dPushState->afterSave = nil)
    when(afterSave
      dbRegPostSaveTrigger('vl3dPushSaved)
      vl3dPushState->afterSave = t
    )
  )
  t
)

procedure(vl3dPushKeyOf(cv)
  strcat(cv~>libName "/" cv~>cellName "/" cv~>viewName)
)

; Is it a cell of the layout that was pushed last?
procedure(vl3dPushIsUsed(key)
  vl3dPushState->used && vl3dPushState->used[key]
)

procedure(vl3dPushIsLayout(cv)
  cv && dbobjectp(cv) && cv~>cellViewType == "maskLayout" && !cv~>superMaster && !cv~>isParamCell
)

procedure(vl3dPushQuoted(text)
  when(rexMatchp("'" text) error("VL3D: a quote in %s" text))
  strcat("'" text "'")
)

; Sends the cellview `cv`, the top of the current window by default. A cell of the layout pushed before
; updates that layout.
procedure(vl3dPush(@optional cv)
  let((window top)
    window = car(errset(hiGetCurrentWindow() nil))
    cv = or(cv window~>topCellView car(errset(geGetEditCellView() nil)))
    cond(
      (!vl3dPushIsLayout(cv) warn("VL3D: the current window shows no layout\n") nil)
      (vl3dPushState->running vl3dPushState->again = list(cv) t)
      (t
        top = if(vl3dPushIsUsed(vl3dPushKeyOf(cv)) then vl3dPushState->top else vl3dPushKeyOf(cv))
        vl3dPushDump(top list(vl3dPushKeyOf(cv)) t))
    )
  )
)

procedure(vl3dPushSaved(cv @rest ignored)
  when(vl3dPushIsLayout(cv) && vl3dPushIsUsed(vl3dPushKeyOf(cv))
    vl3dPush(cv)
  )
  t
)

; Describes the cells `keys` of the layout `top` and the edited ones; `short`: name the cells in them only.
procedure(vl3dPushDump(top keys short)
  let((path roots unsaved identity started result priority)
    started = getCurrentTime()
    unless(isDir(vl3dPushState->dataDir)
      sh(strcat("umask 077; mkdir -p " vl3dPushQuoted(vl3dPushState->dataDir)))
    )
    foreach(cv dbGetOpenCellViews()
      when(vl3dPushIsLayout(cv) && cv~>modifiedButNotSaved
        unsaved = cons(vl3dPushKeyOf(cv) unsaved)
      )
    )
    unsaved = setof(key unsaved or(member(key keys) vl3dPushIsUsed(key)))
    foreach(key append(keys unsaved)
      unless(member(key roots) roots = cons(key roots))
    )
    identity = lambda((key) parseString(key "/"))
    path = makeTempFileName(strcat(vl3dPushState->dataDir "/.push"))
    result = errset(
      if(short || car(keys) != top then
        vl3dExport(apply(identity list(top)) path ?roots mapcar(identity roots) ?known short ?refresh nil)
      else
        vl3dExport(apply(identity list(top)) path ?refresh nil)
      ) t)
    if(result then
      vl3dPushState->running = list(top roots path short compareTime(getCurrentTime() started))
      vl3dPushState->output = ""
      ; Subprocesses run at a low priority by default, and somebody is waiting for this one.
      priority = ipcGetPriority()
      ipcSetPriority(0)
      ipcBeginProcess(strcat("exec env -u LD_LIBRARY_PATH -u LD_PRELOAD -u PYTHONHOME -u PYTHONPATH "
          if(vl3dPushState->profile then strcat("VL3D_PDK_PROFILE=" vl3dPushQuoted(vl3dPushState->profile) " ") else "")
          vl3dPushQuoted(vl3dPushState->python) " " vl3dPushQuoted(strcat(vl3dPushState->tools "/oa_session.py"))
          " push --cds-lib " vl3dPushQuoted(vl3dPushState->cdsLib) " --dump " vl3dPushQuoted(path) " --top " vl3dPushQuoted(top)
          " --unsaved " vl3dPushQuoted(buildString(unsaved ",")) " --data-dir " vl3dPushQuoted(vl3dPushState->dataDir)
          " --manifest " vl3dPushQuoted(strcat(vl3dPushState->dataDir "/manifest.json")) " 2>&1")
        "" 'vl3dPushData 'vl3dPushData 'vl3dPushDone)
      ipcSetPriority(priority)
      t
    else
      when(isFile(path) deleteFile(path))
      nil
    )
  )
)

procedure(vl3dPushData(process data)
  vl3dPushState->output = strcat(vl3dPushState->output data)
)

procedure(vl3dPushDone(process status)
  let((job output missing again)
    job = vl3dPushState->running
    output = vl3dPushState->output
    vl3dPushState->running = nil
    when(isFile(caddr(job)) deleteFile(caddr(job)))
    cond(
      ((status == 3 && nth(3 job))
        ; The other side does not have these cells, or not as they are now.
        foreach(line parseString(output "\n")
          when(rexMatchp("^MISSING " line) missing = cdr(parseString(line)))
        )
        if(member(car(job) missing) then
          vl3dPushDump(car(job) list(car(job)) nil)
        else
          vl3dPushDump(car(job) append(cadr(job) setof(key missing !member(key cadr(job)))) nil)
        ))
      (status == 0
        if(vl3dPushState->top == car(job) then
          foreach(key cadr(job) vl3dPushState->used[key] = nil)
        else
          vl3dPushState->used = makeTable('vl3dPushUsed nil)
        )
        vl3dPushState->top = car(job)
        foreach(key cons(car(job) cadr(job)) vl3dPushUse(key))
        printf("VL3D: %s (read in %d s)\n" buildString(parseString(output "\n") "; ") nth(4 job)))
      (t warn("VL3D: the layout was not sent: %s\n" output))
    )
    again = vl3dPushState->again
    when(again && !vl3dPushState->running
      vl3dPushState->again = nil
      vl3dPush(car(again))
    )
  )
)

; Notes the cells of the pushed layout, to know which edits and saves belong to it.
procedure(vl3dPushUse(key)
  let((identity cv)
    unless(vl3dPushState->used[key]
      identity = parseString(key "/")
      vl3dPushState->used[key] = t
      cv = dbOpenCellViewByType(car(identity) cadr(identity) caddr(identity) "" "r")
      when(cv
        foreach(header cv~>instHeaders
          when(vl3dPushIsLayout(header~>master)
            vl3dPushUse(strcat(header~>libName "/" header~>cellName "/" header~>viewName)))
        )
        dbClose(cv)
      )
    )
  )
)

printf("VL3D: vl3dPush() sends the layout of the current window to %s\n" vl3dPushState->dataDir)
