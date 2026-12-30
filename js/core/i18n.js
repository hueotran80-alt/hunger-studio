/**
 * File: js/core/i18n.js
 * Lightweight Vietnamese / English (VI / EN) internationalization helper for
 * Hunger 3D Studio, Hunger Motion workspace, Cloud Panel, and Feedback Dialog.
 *
 * Persists user preference in localStorage (`hunger_lang`) and supports `?lang=vi|en`.
 * Default language is `en` to stay deterministic across automated suites while
 * letting any user switch VI <-> EN in one click without page reload.
 */

const STORAGE_KEY = 'hunger_lang';
export const SUPPORTED_LANGS = Object.freeze(['en', 'vi']);

const STRINGS = {
  en: {
    'shell.close': 'Close',
    'add.mesh': 'Mesh',
    'add.plane': 'Plane',
    'add.cube': 'Cube',
    'add.circle': 'Circle',
    'add.uv.sphere': 'UV Sphere',
    'add.ico.sphere': 'Ico Sphere',
    'add.cylinder': 'Cylinder',
    'add.cone': 'Cone',
    'add.torus': 'Torus',
    'add.grid': 'Grid',
    'add.capsule': 'Capsule',
    'add.pipe.tube': 'Pipe / Tube',
    'add.monkey.suzanne': 'Monkey (Suzanne)',
    'add.curve': 'Curve',
    'add.bezier.curve': 'Bezier Curve',
    'add.bezier.circle': 'Bezier Circle',
    'add.nurbs.path': 'NURBS Path',
    'add.text.3d': 'Text (3D)',
    'add.light': 'Light',
    'add.point.light': 'Point Light',
    'add.sun.light': 'Sun Light',
    'add.spot.light': 'Spot Light',
    'add.area.light': 'Area Light',
    'add.camera': 'Camera',
    'add.image': 'Image',
    'add.reference': 'Reference',
    'add.background': 'Background',
    'add.mesh.plane': 'Mesh Plane',
    'add.character.armature': 'Character & Armature',
    'add.human.head.bust': 'Human Head Bust',
    'add.studio.athlete.cc0': 'Studio Athlete (CC0)',
    'add.cyber.droid.cc0': 'Cyber Droid (CC0)',
    'add.mustang.horse.gallop.cc0': 'Mustang Horse — Gallop (CC0)',
    'add.articulated.mannequin': 'Articulated Mannequin',
    'add.humanoid.standard.rig.22.bones': 'Humanoid Standard Rig (22 Bones)',
    'add.humanoid.pro.rig.56.bones': 'Humanoid Pro Rig (56 Bones)',
    'add.quadruped.animal.rig.dog.cat.horse': 'Quadruped Animal Rig (Dog/Cat/Horse)',
    'add.bird.winged.creature.rig': 'Bird / Winged Creature Rig',
    'add.fish.aquatic.swimmer.rig': 'Fish / Aquatic Swimmer Rig',
    'add.snake.dragon.spine.rig': 'Snake / Dragon Spine Rig',
    'add.spider.multi.legged.mech.rig': 'Spider / Multi-Legged Mech Rig',
    'add.vehicle.rover.turret.rig': 'Vehicle / Rover & Turret Rig',
    'add.auto.rig.bind.armature.to.mesh': 'Auto-Rig / Bind Armature to Mesh',
    'add.foliage.gpu.scatter': 'Foliage / GPU Scatter…',
    'edit.history': 'Undo History…',
    'help.preferences': 'Preferences & Habits…',
    'file.gltfOptions': 'glTF / GLB Options…',
    'file.exportStep': 'CAD Selection (.step)',
    'file.currentPose': 'Current pose',
    'file.printColors': 'Solids + color',
    'file.objGeometry': 'Mesh + UV',
    'file.stlGeometry': 'Mesh only',
    'file.plyGeometry': 'Mesh or points',
    'file.gamePack': 'Game Pack (.glb)',
    'file.assetPack': 'Asset Pack / ZIP / Folder (.zip, .obj+.mtl+tex)',
    'shell.find': 'Search',
    'shell.prefs': 'Preferences',
    'shell.view': 'Viewport Shading',
    'shell.lights': 'Lighting',
    'shell.quality': 'Render Quality (Look-Dev)',
    'shell.fast': 'Fast',
    'shell.orbit': 'Fast Orbit (Dynamic LOD / DPR)',
    'shell.exposure': 'Path Trace Exposure',
    'shell.material': 'MatCap Style',
    'shell.environment': 'HDRI Environment (IBL)',
    'shell.background': 'HDRI as Viewport Background',
    'shell.intensity': 'Intensity:',
    'shell.blur': 'Bg Blur:',
    'shell.rotation': 'Rotation:',
    'shell.floor': 'Shadow Catcher Floor',
    'shell.fog': 'Atmospheric Fog',
    'shell.distance': 'Distance:',
    'shell.sky': 'Dynamic Sky & Sun',
    'shell.elevation': 'Elevation:',
    'shell.azimuth': 'Azimuth:',
    'shell.category.Theme': 'Theme',
    'shell.category.Shading': 'Shading',
    'shell.category.Layout': 'Layout',
    'shell.category.Workspace': 'Workspace',
    'shell.category.Keymap': 'Keymap',
    'shell.category.Add': 'Add',
    'shell.category.Export': 'Export',
    'shell.category.Viewport': 'Viewport',
    'shell.category.Inspector': 'Inspector',
    'shell.addons': 'Add-ons',
    'shell.appearance': 'Appearance',
    'shell.navigation': 'Navigation',
    'shell.shortcuts': 'Shortcuts',
    'shell.sections': 'Sections',
    'shell.theme': 'Theme',
    'shell.density': 'Density',
    'shell.sidebar': 'Sidebar',
    'shell.inspector': 'Inspector',
    'shell.presets': 'Navigation presets',
    'shell.filter': 'Search shortcuts',
    'shell.search': 'Search actions…',
    'shell.conflict': 'Conflict with ',
    'shell.reset': 'Reset',
    'shell.import': 'Import',
    'shell.export': 'Export',
    'shell.confirm': 'Confirm?',
    'shell.resetAll': 'Reset all',
    'shell.save': 'Save',
    'shell.cancel': 'Cancel',
    'shell.workspace': 'Custom workspace name',
    'shell.pose': 'New pose name',
    'shell.remove': 'Delete workspace',
    'shell.failed': 'Could not open panel',
    'shell.destructive': 'Allow destructive action',
    // Top Menu Bar
    'menu.file': 'File',
    'menu.edit': 'Edit',
    'menu.add': 'Add',
    'menu.render': 'Render',
    'menu.window': 'Window',
    'menu.help': 'Help',
    'win.restoreOutliner': 'Restore Outliner',
    'win.restoreInspector': 'Restore Properties',
    'win.toggleDock': 'Toggle Bottom Dock',
    'win.resetLayout': 'Reset Workspace Layout',
    'header.export': 'Export',
    'header.copilot': 'AI Copilot',
    'stats.objects': 'Objects',
    'stats.verts': 'Vertices',
    'stats.vertsShort': 'Verts',
    'stats.edges': 'Edges',
    'stats.faces': 'Faces',
    'stats.tris': 'Triangles',
    'stats.trisShort': 'Tris',
    'stats.overlayToggle': 'Viewport Statistics',
    'stats.hintsObject': 'LMB Select · MMB Orbit · G/R/S Transform · Tab Edit',
    'stats.hintsEdit': '1/2/3 Vert/Edge/Face · E Extrude · Ctrl+B Bevel · Tab Object',
    'mobile.tools': 'Tools',
    'viewport.noShader': 'No Shader',

    // File menu items
    'file.new': 'New Project',
    'file.open': 'Open Project (.blend.json / .wbs)',
    'file.save': 'Save Project (.blend.json)',
    'file.saveWbs': 'Save Package (.wbs)',
    'file.share': 'Share / Embed 3D...',
    'file.cloud': 'Cloud / Account...',
    'file.publish': 'Publish to Hunger Community...',
    'file.import': 'Import',
    'file.export': 'Export',
    'file.renderPng': 'Render Image (.png)',
    'file.renderTransparent': 'Render Transparent (.png)',
    'file.renderAnimation': 'Render Animation (Video)...',

    // Edit menu items
    'edit.undo': 'Undo',
    'edit.redo': 'Redo',
    'edit.duplicate': 'Duplicate Object',
    'edit.duplicateLinked': 'Duplicate Linked (0 Extra RAM)',
    'edit.batchGpu': 'Batch Selected to GPU Instances',
    'edit.delete': 'Delete Selected',
    'edit.group': 'Group Objects',
    'edit.ungroup': 'Ungroup',

    // Render menu items
    'render.viewport': 'Viewport Render Image',
    'render.transparent': 'Render with Transparent BG',
    'render.animation': 'Render Animation (Video)...',
    'render.pathtrace': 'Path Tracing (Cycles-Style)...',

    // Help menu items
    'help.shortcuts': 'Keyboard Shortcuts',
    'help.ai': 'Open AI 3D Copilot',
    'help.aiSettings': 'AI Copilot Model Settings',
    'help.language': 'Language: English (Switch to Vietnamese)',
    'help.feedback': 'Send Beta Feedback...',
    'help.about': 'About Hunger',

    // Workspaces & Header
    'ws.motion': 'Motion',
    'ws.layout': 'Layout',
    'ws.viewport': 'Viewport (Full)',
    'ws.advanced': 'Advanced',
    'ws.modeling': 'Modeling',
    'ws.scripting': 'Scripting (DSL)',
    'ws.ai': 'AI 3D Studio',
    'header.feedback': 'Feedback',
    'header.feedbackTitle': 'Send Beta Feedback or Report a Bug',
    'header.langTitle': 'Switch Language (English / Vietnamese)',
    'header.objects': 'Objects:',
    'header.verts': 'Verts:',
    'header.faces': 'Faces:',
    'header.fps': 'FPS:',
    'header.frame': 'Frame:',

    // Bottom Dock & Side Panels
    'dock.panels': 'Panels',
    'dock.scripting': 'Scripting',
    'dock.materials': 'Materials',
    'dock.pose': 'Pose',
    'dock.timeline': 'Timeline',
    'dock.physics': 'Physics',
    'dock.graph': 'Graph Editor',
    'dock.uv': 'UV Editor',
    'dock.mocap': 'AI Mocap',
    'dock.hunyuan': 'Image to 3D',
    'dock.stem': 'STEM Lab',
    'dock.shader': 'Shader Nodes',
    'dock.assets': 'Asset Library',

    // Motion / Mocap Workspace UI
    'mocap.clipEditor': 'Movie Clip Editor',
    'mocap.notAnalyzed': 'Not Analyzed',
    'mocap.ready': 'Ready',
    'mocap.noVideo': 'No Video',
    'mocap.emptyPrompt': 'Select a sample video or upload your own to begin analysis',
    'mocap.play': '▶ Play',
    'mocap.advancedTools': 'Advanced Tools',
    'mocap.fullPipeline': 'Analyze & Apply Full Video (100%)',
    'mocap.trackAi': '1. Track AI',
    'mocap.applyModel': '2. Apply to Model',
    'mocap.cancel': '✕ Cancel',
    'mocap.syncTimeline': 'Sync Studio Timeline',
    'mocap.skeleton2d': '2D Skeleton',
    'mocap.card1': 'Video Source & Target Character',
    'mocap.sourceVideo': 'Source Video',
    'mocap.load': 'Load',
    'mocap.uploadVideo': 'Upload Local Video (.mp4, .webm, .mov)',
    'mocap.uploadChar': 'Upload 3D Character (.glb, .vrm, .fbx, .obj)',
    'mocap.autoRig': 'Auto-Rig',
    'mocap.addRig': '+ Rig',
    'mocap.targetChar': 'Target 3D Character',
    'mocap.refresh': 'Refresh',
    'mocap.unriggedTag': 'Unrigged - Auto-Rig',
    'mocap.autoLoadPlaceholder': '(Auto-load Studio Athlete CC0 when clicking Analyze & Apply)',
    'mocap.rigNoChar': 'No character selected',
    'mocap.rigEmptyHint': 'Upload a custom .glb/.vrm/.fbx/.obj character or load a CC0 starter rig.',
    'mocap.rigUnrigged': 'Unrigged',
    'mocap.rigIncomplete': 'Missing key humanoid joints',
    'mocap.rigClickAutoRig': 'click Auto-Rig to bind a pro skeleton.',
    'mocap.rigStaticHint': 'Static 3D mesh detected. Click Auto-Rig to automatically fit a 56-bone humanoid skeleton.',
    'mocap.card2': 'Scope & Retarget Filtering',
    'mocap.engineMode': 'Inference Engine',
    'mocap.modelTier': 'AI Model Accuracy',
    'mocap.captureRange': 'Capture Range',
    'mocap.frameStep': 'Frame Step',
    'mocap.subjectMode': 'Single Subject Focus (Anti-Intruder)',
    'mocap.autoAlign': 'Auto-Align Facing',
    'mocap.floorContact': 'Floor Contact',
    'mocap.rootMotion': 'Root Hip Motion',
    'mocap.footLock': 'Foot-Lock IK',
    'mocap.handsFingers': 'Hands & Fingers',
    'mocap.faceExpr': 'Face & Expressions',
    'mocap.camComp': 'Cam Pan/Zoom Comp.',
    'mocap.smoothing': 'Motion Smoothing (SLERP)',
    'mocap.depthStab': 'Depth Stability Z (Anti-Twist)',
    'mocap.yawFront': '0° Front',
    'mocap.yawLeft': '-90° Left',
    'mocap.yawRight': '+90° Right',
    'mocap.yawBack': '180° Back',
    'mocap.card3': 'Export & Render 3D Video',
    'mocap.format': 'Format',
    'mocap.resolution': 'Resolution',
    'mocap.fps': 'FPS',
    'mocap.includeAudio': 'Include Source Audio / Music',
    'mocap.renderClip': 'Render Full 3D Clip',
    'mocap.autoCamera': 'Auto-Aim Camera',
    'mocap.followCamera': 'Follow Character',
    'mocap.cameraAngle': 'Camera View Angle',
    'mocap.cameraPitch': 'Camera Pitch Angle',
    'mocap.lensFov': 'Lens FOV',
    'mocap.distanceScale': 'Distance Scale',
    'mocap.fitCamera': 'Auto-Frame Camera',
    'mocap.exportGlb': '⬇ Export GLB',
    'mocap.exportBvh': '⬇ Export BVH',
    'mocap.exportFbx': '⬇ Export FBX',
    'mocap.card4': 'Manual Bone Posing (FK / IK)',
    'mocap.enablePosing': 'Enable Bone Posing',
    'mocap.rest': 'Rest',
    'mocap.mirror': 'Mirror',
    'mocap.loadMocap': 'Load Mocap',
    'mocap.exportPose': 'Export Pose',
    'mocap.bake': 'Bake',

    // Feedback Dialog
    'fb.title': 'Beta Feedback & Bug Report',
    'fb.category': 'Category',
    'fb.cat.bug': 'Bug report',
    'fb.cat.mocap': 'Mocap / Tracking',
    'fb.cat.export': 'GLB / Export',
    'fb.cat.performance': 'Performance / Load speed',
    'fb.cat.feature': 'Feature request',
    'fb.cat.other': 'Other',
    'fb.ratingLabel': 'Experience rating (optional, 1 = poor, 5 = great)',
    'fb.messageLabel': 'What happened or what should we improve?',
    'fb.placeholder': 'Describe the steps, video format, rig, or suggestion...',
    'fb.cancel': 'Cancel',
    'fb.submit': 'Send Feedback',
    'fb.sending': 'Sending feedback...',
    'fb.minChars': 'Please enter at least 3 characters.',
    'fb.success': 'Thank you. Your feedback has been recorded.',
    'fb.errorPrefix': 'Could not send feedback:',
    'fb.contextNote': 'No personal email or local files are uploaded.',

    // Cloud Panel
    'cp.title': 'Cloud Studio',
    'cp.tab.account': 'Account',
    'cp.tab.projects': 'Projects',
    'cp.tab.community': 'Community',
    'cp.tab.credits': 'Credits',
    'cp.authTitle': 'Account Sign In',
    'cp.oauthGoogle': 'Continue with Google',
    'cp.oauthGithub': 'Continue with GitHub',
    'cp.passwordLabel': 'Password (min 6 characters)',
    'cp.signIn': 'Sign In',
    'cp.signUp': 'Sign Up',
    'cp.magicLink': 'Send Magic Link',
    'cp.forgotPassword': 'Forgot Password',
    'cp.authHint': 'Sign in with email/password or a magic link. Use Forgot Password to send a recovery link to your email.',
    'cp.refresh': 'Refresh',
    'cp.changePassword': 'Change Password',
    'cp.exportData': 'Export Data',
    'cp.signOut': 'Sign Out',
    'cp.deleteAccount': 'Delete Account',

    // About / Shortcuts
    'about.title': 'About Hunger',
    'about.body':
      '3D web-native studio: modeling, rigging, AI mocap, animation, simulation, path tracing & interchange.\n' +
      'Familiar 3D workflow & shortcuts built for the web.\n\n' +
      'Open Help -> Keyboard Shortcuts to view the full searchable shortcut list.',
    'shortcuts.title': 'Hunger Shortcuts',

    // Preferences Dialog
    'prefs.title': 'Studio Preferences',
    'prefs.subtitle': 'Appearance, navigation personas & custom shortcuts',
    'prefs.tab.appearance': 'Appearance & Layout',
    'prefs.tab.navigation': 'Navigation & Habits',
    'prefs.tab.shortcuts': 'Custom Shortcuts',
    'prefs.section.theme': 'Color Theme',
    'prefs.section.scale': 'UI Scale',
    'prefs.scaleReset': 'Reset 100%',
    'prefs.section.density': 'Interface Density',
    'prefs.density.compact': 'Compact',
    'prefs.density.comfortable': 'Comfortable',
    'prefs.density.spacious': 'Spacious',
    'prefs.section.sidebarSide': 'Sidebar Position',
    'prefs.sidebar.left': 'Left',
    'prefs.sidebar.right': 'Right',
    'prefs.section.inspectorMode': 'Inspector Complexity',
    'prefs.section.language': 'Language',
    'prefs.lang.en': 'English',
    'prefs.lang.vi': 'Tiếng Việt',
    'prefs.shortcuts.filterPlaceholder': 'Filter actions or shortcuts...',
    'prefs.shortcuts.action': 'Action',
    'prefs.shortcuts.binding': 'Shortcut',
    'prefs.shortcuts.record': 'Record Key',
    'prefs.shortcuts.recording': 'Press key...',
    'prefs.shortcuts.reset': 'Reset',
    'prefs.shortcuts.conflict': 'Conflicts with',
    'prefs.shortcuts.empty': 'No matching actions found.',
    'prefs.action.move': 'Move / Grab',
    'prefs.action.rotate': 'Rotate',
    'prefs.action.scale': 'Scale',
    'prefs.action.focus': 'Focus Selection',
    'prefs.action.toggleEdit': 'Toggle Edit Mode',
    'prefs.action.toggleSidebar': 'Toggle Sidebar / N-Panel',
    'prefs.action.duplicate': 'Duplicate Selection',
    'prefs.action.deleteObj': 'Delete Selected',
    'prefs.action.commandPalette': 'Command Palette',
    'prefs.action.quickFavorites': 'Quick Favorites',
    'prefs.action.preferences': 'Open Preferences',
    'prefs.action.openProject': 'Open Project',
    'prefs.action.newProject': 'New Project',
    'prefs.shortcuts.reserved': 'Browser-reserved shortcut cannot be bound: ',
    'prefs.shortcuts.unbound': 'Unassigned',
    'dv.viewport': '3D Viewport',
    'dv.panels': 'Panels',
    'dv.float': 'Float Panel',
    'dv.dockBack': 'Dock Panel Back',
    'dv.resetLayout': 'Reset Workspace Layout',
    'panel.outliner': 'Outliner',
    'panel.properties': 'Properties',
    'dock.assetBrowser': 'Asset Browser',
    'ab.search': 'Search materials, landscapes, trees, props…',
    'ab.alignNormal': 'Align Drop to Normal',
    'ab.alignNormalTip': 'Align dropped props/primitives to the surface normal',
    'ab.localFolder': 'Local Folder',
    'ab.localFolderTip': 'Pick a local folder containing downloaded 3D assets for 1-click import',
    'ab.import': 'Import…',
    'ab.importTip': 'Import one or more 3D files directly from disk',
    'ab.creditsTip': 'CC-BY attributions and Fab license terms',
    'ab.category': 'Category:',
    'ab.statusHint': 'Double-click or drag onto the 3D Viewport to apply or spawn (PBR Materials, Foliage, HDRI, Community).',
    'ab.statusOffline': 'Online catalog unavailable. Local/Fab assets remain usable.',
    'prefs.footer.export': 'Export .hunger-prefs.json',
    'prefs.footer.import': 'Import .hunger-prefs.json',
    'prefs.footer.resetAll': 'Reset All to Defaults',
    'prefs.footer.done': 'Done',
    'prefs.status.imported': 'Preferences imported.',
    'prefs.status.importError': 'Failed to import preferences:',
    'prefs.status.reset': 'All preferences restored to defaults.',

    // Themes
    'theme.studio-graphite': 'Studio Graphite',
    'theme.studio-graphite.desc': 'Neutral dark slate balanced for long look-dev sessions',
    'theme.blender-classic': 'Blender Classic',
    'theme.blender-classic.desc': 'Classic Blender 4.x charcoal with warm orange highlights',
    'theme.obsidian-high-contrast': 'High-Contrast Obsidian',
    'theme.obsidian-high-contrast.desc': 'Deep black surfaces and crisp borders for maximum legibility',
    'theme.daylight-studio': 'Daylight Studio',
    'theme.daylight-studio.desc': 'Clean light workspace for bright rooms and classrooms',

    // Navigation Personas
    'nav.blender-pro.title': 'Blender Pro',
    'nav.blender-pro.desc': 'MMB / Alt+LMB Orbit, Shift+MMB Pan, LMB Box Select, G/R/S',
    'nav.industry-standard.title': 'Industry Standard (Maya / Unity)',
    'nav.industry-standard.desc': 'Alt+LMB Orbit, Alt+MMB Pan, Alt+RMB Zoom, W/E/R gizmo, F Focus',
    'nav.laptop-trackpad.title': 'Laptop Trackpad',
    'nav.laptop-trackpad.desc': 'Two-finger Pan/Orbit without middle mouse, Space+Drag Pan, Pinch Zoom',
    'nav.creator-simple.title': 'Creator / Simple',
    'nav.creator-simple.desc': 'LMB Orbit, RMB Pan, B Box Select',

    // Command Palette & Quick Favorites
    'cmd.paletteTitle': 'Command Palette',
    'cmd.searchPlaceholder': 'Type a command or shortcut...',
    'cmd.empty': 'No commands match your search.',
    'cmd.frequent': 'Frequent',
    'cmd.usedPrefix': 'Used',
    'cmd.favoritesTitle': 'Quick Favorites',
    'cmd.favoritesEmpty': 'No quick favorites pinned yet.',
    'cmd.manageAll': 'Search All Commands (Ctrl+K)',
    'cmd.pinFavorite': 'Pin to Quick Favorites (Q)',
    'cmd.unpinFavorite': 'Unpin from Quick Favorites',

    // Inspector Simple / Pro & Pinning
    'insp.modeLabel': 'Mode',
    'insp.simple': 'Simple',
    'insp.pro': 'Pro',
    'insp.pinnedTitle': 'Pinned Properties',
    'insp.pinProperty': 'Pin to top',
    'insp.unpinProperty': 'Unpin property',
    'insp.switchToPro': 'Switch to Pro for advanced settings',
    'insp.proHiddenHint': 'Advanced technical panels are hidden in Simple mode.',
  },

  vi: {
    'shell.close': 'Đóng',
    'add.mesh': 'Lưới',
    'add.plane': 'Mặt phẳng',
    'add.cube': 'Khối lập phương',
    'add.circle': 'Hình tròn',
    'add.uv.sphere': 'Cầu UV',
    'add.ico.sphere': 'Cầu đa diện',
    'add.cylinder': 'Hình trụ',
    'add.cone': 'Hình nón',
    'add.torus': 'Hình xuyến',
    'add.grid': 'Lưới ô',
    'add.capsule': 'Viên nang',
    'add.pipe.tube': 'Ống',
    'add.monkey.suzanne': 'Đầu khỉ (Suzanne)',
    'add.curve': 'Đường cong',
    'add.bezier.curve': 'Đường Bézier',
    'add.bezier.circle': 'Vòng tròn Bézier',
    'add.nurbs.path': 'Đường NURBS',
    'add.text.3d': 'Văn bản 3D',
    'add.light': 'Ánh sáng',
    'add.point.light': 'Đèn điểm',
    'add.sun.light': 'Ánh sáng mặt trời',
    'add.spot.light': 'Đèn rọi',
    'add.area.light': 'Đèn diện tích',
    'add.camera': 'Máy quay',
    'add.image': 'Hình ảnh',
    'add.reference': 'Ảnh tham chiếu',
    'add.background': 'Ảnh nền',
    'add.mesh.plane': 'Mặt phẳng ảnh',
    'add.character.armature': 'Nhân vật và khung xương',
    'add.human.head.bust': 'Tượng đầu người',
    'add.studio.athlete.cc0': 'Vận động viên (CC0)',
    'add.cyber.droid.cc0': 'Robot (CC0)',
    'add.mustang.horse.gallop.cc0': 'Ngựa Mustang phi nước đại (CC0)',
    'add.articulated.mannequin': 'Ma-nơ-canh có khớp',
    'add.humanoid.standard.rig.22.bones': 'Khung xương người (22 xương)',
    'add.humanoid.pro.rig.56.bones': 'Khung xương người nâng cao (56 xương)',
    'add.quadruped.animal.rig.dog.cat.horse': 'Khung xương bốn chân (chó, mèo, ngựa)',
    'add.bird.winged.creature.rig': 'Khung xương chim và sinh vật có cánh',
    'add.fish.aquatic.swimmer.rig': 'Khung xương cá và thủy sinh',
    'add.snake.dragon.spine.rig': 'Khung xương rắn và rồng',
    'add.spider.multi.legged.mech.rig': 'Khung xương nhện và máy nhiều chân',
    'add.vehicle.rover.turret.rig': 'Khung xe và tháp pháo',
    'add.auto.rig.bind.armature.to.mesh': 'Tự động gắn xương vào lưới',
    'add.foliage.gpu.scatter': 'Rải cây bằng GPU…',
    'edit.history': 'Lịch sử hoàn tác…',
    'help.preferences': 'Tùy chỉnh…',
    'file.gltfOptions': 'Tùy chọn glTF / GLB…',
    'file.exportStep': 'Chi tiết hoặc cụm CAD đã chọn (.step)',
    'file.currentPose': 'Tư thế hiện tại',
    'file.printColors': 'Khối + màu',
    'file.objGeometry': 'Lưới + UV',
    'file.stlGeometry': 'Chỉ lưới',
    'file.plyGeometry': 'Lưới hoặc điểm',
    'file.gamePack': 'Gói trò chơi (.glb)',
    'file.assetPack': 'Gói tài nguyên / ZIP / Thư mục (.zip, .obj+.mtl+tex)',
    'shell.find': 'Tìm lệnh',
    'shell.prefs': 'Tùy chỉnh',
    'shell.view': 'Hiển thị khung nhìn',
    'shell.lights': 'Ánh sáng',
    'shell.quality': 'Chất lượng xem trước',
    'shell.fast': 'Nhanh',
    'shell.orbit': 'Xoay nhanh (LOD / DPR)',
    'shell.exposure': 'Phơi sáng Path Trace',
    'shell.material': 'Kiểu MatCap',
    'shell.environment': 'Môi trường HDRI (IBL)',
    'shell.background': 'Dùng HDRI làm nền',
    'shell.intensity': 'Cường độ:',
    'shell.blur': 'Mờ nền:',
    'shell.rotation': 'Góc xoay:',
    'shell.floor': 'Sàn nhận bóng',
    'shell.fog': 'Sương mù',
    'shell.distance': 'Khoảng cách:',
    'shell.sky': 'Bầu trời và mặt trời',
    'shell.elevation': 'Góc cao:',
    'shell.azimuth': 'Phương vị:',
    'shell.category.Theme': 'Chủ đề',
    'shell.category.Shading': 'Hiển thị',
    'shell.category.Layout': 'Bố cục',
    'shell.category.Workspace': 'Không gian',
    'shell.category.Keymap': 'Phím tắt',
    'shell.category.Add': 'Thêm',
    'shell.category.Export': 'Xuất',
    'shell.category.Viewport': 'Khung nhìn',
    'shell.category.Inspector': 'Thuộc tính',
    'shell.addons': 'Tiện ích',
    'shell.appearance': 'Giao diện',
    'shell.navigation': 'Điều hướng',
    'shell.shortcuts': 'Phím tắt',
    'shell.sections': 'Danh mục',
    'shell.theme': 'Chủ đề',
    'shell.density': 'Mật độ',
    'shell.sidebar': 'Thanh bên',
    'shell.inspector': 'Thuộc tính',
    'shell.presets': 'Kiểu điều khiển',
    'shell.filter': 'Tìm phím tắt',
    'shell.search': 'Tìm thao tác…',
    'shell.conflict': 'Trùng với ',
    'shell.reset': 'Đặt lại',
    'shell.import': 'Nhập',
    'shell.export': 'Xuất',
    'shell.confirm': 'Xác nhận?',
    'shell.resetAll': 'Mặc định',
    'shell.save': 'Lưu',
    'shell.cancel': 'Hủy',
    'shell.workspace': 'Tên không gian làm việc',
    'shell.pose': 'Tên tư thế mới',
    'shell.remove': 'Xóa không gian làm việc',
    'shell.failed': 'Không thể mở bảng',
    'shell.destructive': 'Cho phép thao tác phá hủy',
    // Top Menu Bar
    'menu.file': 'Tệp',
    'menu.edit': 'Chỉnh sửa',
    'menu.add': 'Thêm',
    'menu.render': 'Kết xuất',
    'menu.window': 'Cửa sổ',
    'menu.help': 'Trợ giúp',
    'win.restoreOutliner': 'Hiện lại Outliner',
    'win.restoreInspector': 'Hiện lại Thuộc tính',
    'win.toggleDock': 'Ẩn / Hiện thanh Dock dưới',
    'win.resetLayout': 'Đặt lại bố cục mặc định',
    'header.export': 'Xuất 3D',
    'header.copilot': 'AI Copilot',
    'stats.objects': 'Đối tượng',
    'stats.verts': 'Đỉnh',
    'stats.vertsShort': 'Đỉnh',
    'stats.edges': 'Cạnh',
    'stats.faces': 'Mặt',
    'stats.tris': 'Tam giác',
    'stats.trisShort': 'Tam giác',
    'stats.overlayToggle': 'Thống kê lưới',
    'stats.hintsObject': 'Chuột trái Chọn · Chuột giữa Xoay · G/R/S Biến đổi · Tab Sửa lưới',
    'stats.hintsEdit': '1/2/3 Đỉnh/Cạnh/Mặt · E Đùn khối · Ctrl+B Vát cạnh · Tab Vật thể',
    'mobile.tools': 'Công cụ',
    'viewport.noShader': 'Tắt Shader',

    // File menu items
    'file.new': 'Dự án mới',
    'file.open': 'Mở dự án (.blend.json / .wbs)',
    'file.save': 'Lưu dự án (.blend.json)',
    'file.saveWbs': 'Lưu gói dự án (.wbs)',
    'file.share': 'Chia sẻ / Nhúng 3D...',
    'file.cloud': 'Cloud / Tài khoản...',
    'file.publish': 'Đăng lên Cộng đồng Hunger...',
    'file.import': 'Nhập (Import)',
    'file.export': 'Xuất (Export)',
    'file.renderPng': 'Chụp ảnh khung nhìn (.png)',
    'file.renderTransparent': 'Chụp ảnh nền trong suốt (.png)',
    'file.renderAnimation': 'Xuất video hoạt cảnh...',

    // Edit menu items
    'edit.undo': 'Hoàn tác',
    'edit.redo': 'Làm lại',
    'edit.duplicate': 'Nhân bản đối tượng',
    'edit.duplicateLinked': 'Nhân bản liên kết (0 RAM thêm)',
    'edit.batchGpu': 'Gộp vùng chọn thành GPU Instances',
    'edit.delete': 'Xóa vùng chọn',
    'edit.group': 'Nhóm đối tượng',
    'edit.ungroup': 'Bỏ nhóm',

    // Render menu items
    'render.viewport': 'Kết xuất ảnh khung nhìn',
    'render.transparent': 'Kết xuất nền trong suốt',
    'render.animation': 'Kết xuất video hoạt cảnh...',
    'render.pathtrace': 'Path Tracing (Chuẩn Cycles)...',

    // Help menu items
    'help.shortcuts': 'Phím tắt bàn phím',
    'help.ai': 'Mở AI 3D Copilot',
    'help.aiSettings': 'Cài đặt mô hình AI Copilot',
    'help.language': 'Ngôn ngữ: Tiếng Việt (Chuyển sang English)',
    'help.feedback': 'Gửi góp ý / Báo lỗi Beta...',
    'help.about': 'Giới thiệu Hunger',

    // Workspaces & Header
    'ws.motion': 'Motion',
    'ws.layout': 'Bố cục',
    'ws.viewport': 'Toàn màn hình',
    'ws.advanced': 'Nâng cao',
    'ws.modeling': 'Dựng hình',
    'ws.scripting': 'Lập trình (DSL)',
    'ws.ai': 'AI 3D Studio',
    'header.feedback': 'Góp ý',
    'header.feedbackTitle': 'Gửi góp ý Beta hoặc báo lỗi',
    'header.langTitle': 'Đổi ngôn ngữ (Tiếng Việt / English)',
    'header.objects': 'Vật thể:',
    'header.verts': 'Đỉnh:',
    'header.faces': 'Mặt:',
    'header.fps': 'FPS:',
    'header.frame': 'Khung:',

    // Bottom Dock & Side Panels
    'dock.panels': 'Bảng công cụ',
    'dock.scripting': 'Lập trình',
    'dock.materials': 'Vật liệu',
    'dock.pose': 'Tạo dáng',
    'dock.timeline': 'Dòng thời gian',
    'dock.physics': 'Vật lý',
    'dock.graph': 'Đồ thị F-Curve',
    'dock.uv': 'Biên tập UV',
    'dock.mocap': 'AI Mocap',
    'dock.hunyuan': 'Ảnh sang 3D',
    'dock.stem': 'Phòng lab STEM',
    'dock.shader': 'Nút vật liệu',
    'dock.assets': 'Thư viện tài sản',

    // Motion / Mocap Workspace UI
    'mocap.clipEditor': 'Trình chiếu video đầu vào',
    'mocap.notAnalyzed': 'Chưa phân tích',
    'mocap.ready': 'Sẵn sàng',
    'mocap.noVideo': 'Chưa có video',
    'mocap.emptyPrompt': 'Chọn video mẫu hoặc tải video từ máy để bắt đầu phân tích',
    'mocap.play': '▶ Phát',
    'mocap.advancedTools': 'Công cụ nâng cao',
    'mocap.fullPipeline': 'Phân tích & Áp dụng toàn bộ video (100%)',
    'mocap.trackAi': '1. Quét AI',
    'mocap.applyModel': '2. Áp lên nhân vật',
    'mocap.cancel': '✕ Hủy',
    'mocap.syncTimeline': 'Đồng bộ dòng thời gian',
    'mocap.skeleton2d': 'Khung xương 2D',
    'mocap.card1': 'Nguồn video & Nhân vật 3D',
    'mocap.sourceVideo': 'Video nguồn',
    'mocap.load': 'Nạp',
    'mocap.uploadVideo': 'Tải video từ máy (.mp4, .webm, .mov)',
    'mocap.uploadChar': 'Tải nhân vật 3D lên (.glb, .vrm, .fbx, .obj)',
    'mocap.autoRig': 'Tự gắn xương',
    'mocap.addRig': '+ Xương mẫu',
    'mocap.targetChar': 'Nhân vật 3D mục tiêu',
    'mocap.refresh': 'Làm mới',
    'mocap.unriggedTag': 'Chưa có xương - Tự gắn xương',
    'mocap.autoLoadPlaceholder': '(Tự tải Studio Athlete CC0 khi bấm Phân tích & Áp dụng)',
    'mocap.rigNoChar': 'Chưa chọn nhân vật',
    'mocap.rigEmptyHint': 'Tải nhân vật .glb/.vrm/.fbx/.obj từ máy hoặc nạp nhân vật mẫu CC0.',
    'mocap.rigUnrigged': 'Chưa có xương',
    'mocap.rigIncomplete': 'Thiếu khớp xương người quan trọng',
    'mocap.rigClickAutoRig': 'bấm Tự gắn xương để gắn khung xương chuẩn.',
    'mocap.rigStaticHint': 'Phát hiện lưới 3D tĩnh. Bấm Tự gắn xương để tự căn khớp 56 xương người.',
    'mocap.card2': 'Phạm vi & Bộ lọc chuyển động',
    'mocap.engineMode': 'Bộ xử lý suy luận',
    'mocap.modelTier': 'Độ chính xác mô hình AI',
    'mocap.captureRange': 'Phạm vi khung hình',
    'mocap.frameStep': 'Bước nhảy khung hình',
    'mocap.subjectMode': 'Khóa 1 chủ thể (Chống nhiễu người lạ)',
    'mocap.autoAlign': 'Tự căn hướng mặt',
    'mocap.floorContact': 'Chạm sàn tự động',
    'mocap.rootMotion': 'Chuyển động hông gốc',
    'mocap.footLock': 'Khóa chân IK chống trượt',
    'mocap.handsFingers': 'Bàn tay & Ngón tay',
    'mocap.faceExpr': 'Khuôn mặt & Biểu cảm',
    'mocap.camComp': 'Bù rung / lia máy quay',
    'mocap.smoothing': 'Làm mượt chuyển động (SLERP)',
    'mocap.depthStab': 'Ổn định chiều sâu Z (Chống xoắn)',
    'mocap.yawFront': '0° Trước',
    'mocap.yawLeft': '-90° Trái',
    'mocap.yawRight': '+90° Phải',
    'mocap.yawBack': '180° Sau',
    'mocap.card3': 'Xuất & Kết xuất video 3D',
    'mocap.format': 'Định dạng',
    'mocap.resolution': 'Độ phân giải',
    'mocap.fps': 'FPS',
    'mocap.includeAudio': 'Kèm âm thanh / nhạc video gốc',
    'mocap.renderClip': 'Kết xuất toàn bộ clip 3D',
    'mocap.autoCamera': 'Tự canh góc máy',
    'mocap.followCamera': 'Bám theo nhân vật',
    'mocap.cameraAngle': 'Góc đặt máy quay',
    'mocap.cameraPitch': 'Góc nghiêng máy quay',
    'mocap.lensFov': 'Tiêu cự FOV',
    'mocap.distanceScale': 'Khoảng cách máy',
    'mocap.fitCamera': 'Canh khung nhân vật',
    'mocap.exportGlb': '⬇ Xuất GLB',
    'mocap.exportBvh': '⬇ Xuất BVH',
    'mocap.exportFbx': '⬇ Xuất FBX',
    'mocap.card4': 'Chỉnh tư thế xương thủ công (FK / IK)',
    'mocap.enablePosing': 'Bật chỉnh xương',
    'mocap.rest': 'Mặc định',
    'mocap.mirror': 'Đối xứng',
    'mocap.loadMocap': 'Nạp Mocap',
    'mocap.exportPose': 'Xuất tư thế',
    'mocap.bake': 'Ghi Keyframe',

    // Feedback Dialog
    'fb.title': 'Góp ý Beta & Báo lỗi',
    'fb.category': 'Phân loại',
    'fb.cat.bug': 'Báo lỗi phần mềm',
    'fb.cat.mocap': 'Mocap / Quét chuyển động',
    'fb.cat.export': 'Xuất GLB / Hoạt cảnh',
    'fb.cat.performance': 'Hiệu năng / Tốc độ tải',
    'fb.cat.feature': 'Đề xuất tính năng',
    'fb.cat.other': 'Khác',
    'fb.ratingLabel': 'Đánh giá trải nghiệm (tùy chọn, 1 = chưa tốt, 5 = rất tốt)',
    'fb.messageLabel': 'Bạn gặp vấn đề gì hoặc muốn cải thiện điều gì?',
    'fb.placeholder': 'Mô tả các bước tái hiện, định dạng video, rig hoặc góp ý của bạn...',
    'fb.cancel': 'Hủy',
    'fb.submit': 'Gửi góp ý',
    'fb.sending': 'Đang gửi góp ý...',
    'fb.minChars': 'Vui lòng nhập ít nhất 3 ký tự.',
    'fb.success': 'Cảm ơn bạn. Góp ý của bạn đã được ghi nhận.',
    'fb.errorPrefix': 'Không gửi được góp ý:',
    'fb.contextNote': 'Không tự động tải lên email cá nhân hay tệp trên máy của bạn.',

    // Cloud Panel
    'cp.title': 'Cloud Studio',
    'cp.tab.account': 'Tài khoản',
    'cp.tab.projects': 'Dự án',
    'cp.tab.community': 'Cộng đồng',
    'cp.tab.credits': 'Credit',
    'cp.authTitle': 'Đăng nhập tài khoản',
    'cp.oauthGoogle': 'Tiếp tục với Google',
    'cp.oauthGithub': 'Tiếp tục với GitHub',
    'cp.passwordLabel': 'Mật khẩu (tối thiểu 6 ký tự)',
    'cp.signIn': 'Đăng nhập',
    'cp.signUp': 'Đăng ký',
    'cp.magicLink': 'Gửi link đăng nhập',
    'cp.forgotPassword': 'Quên mật khẩu',
    'cp.authHint': 'Đăng nhập bằng email/mật khẩu hoặc link đăng nhập nhanh. Chọn Quên mật khẩu để nhận link khôi phục qua email.',
    'cp.refresh': 'Làm mới',
    'cp.changePassword': 'Đổi mật khẩu',
    'cp.exportData': 'Xuất dữ liệu',
    'cp.signOut': 'Đăng xuất',
    'cp.deleteAccount': 'Xóa tài khoản',

    // About / Shortcuts
    'about.title': 'Giới thiệu Hunger',
    'about.body':
      'Studio 3D chạy trực tiếp trên trình duyệt: dựng hình, gắn xương, AI mocap, hoạt cảnh, mô phỏng vật lý và path tracing.\n' +
      'Quy trình thao tác và phím tắt quen thuộc chuẩn 3D tối ưu cho web.\n\n' +
      'Mở Trợ giúp -> Phím tắt bàn phím để xem đầy đủ danh sách phím tắt.',
    'shortcuts.title': 'Phím tắt Hunger',

    // Preferences Dialog
    'prefs.title': 'Tùy chỉnh Studio',
    'prefs.subtitle': 'Giao diện, thói quen điều hướng & phím tắt cá nhân',
    'prefs.tab.appearance': 'Giao diện & Bố cục',
    'prefs.tab.navigation': 'Điều hướng & Thói quen',
    'prefs.tab.shortcuts': 'Phím tắt tùy chỉnh',
    'prefs.section.theme': 'Chủ đề màu',
    'prefs.section.scale': 'Tỷ lệ giao diện',
    'prefs.scaleReset': 'Đặt lại 100%',
    'prefs.section.density': 'Mật độ hiển thị',
    'prefs.density.compact': 'Gọn',
    'prefs.density.comfortable': 'Cân đối',
    'prefs.density.spacious': 'Thoáng',
    'prefs.section.sidebarSide': 'Vị trí thanh bên',
    'prefs.sidebar.left': 'Trái',
    'prefs.sidebar.right': 'Phải',
    'prefs.section.inspectorMode': 'Chế độ bảng thuộc tính',
    'prefs.section.language': 'Ngôn ngữ',
    'prefs.lang.en': 'English',
    'prefs.lang.vi': 'Tiếng Việt',
    'prefs.shortcuts.filterPlaceholder': 'Lọc thao tác hoặc phím tắt...',
    'prefs.shortcuts.action': 'Thao tác',
    'prefs.shortcuts.binding': 'Phím tắt',
    'prefs.shortcuts.record': 'Ghi phím',
    'prefs.shortcuts.recording': 'Nhấn phím...',
    'prefs.shortcuts.reset': 'Mặc định',
    'prefs.shortcuts.conflict': 'Trùng với',
    'prefs.shortcuts.empty': 'Không tìm thấy thao tác phù hợp.',
    'prefs.action.move': 'Di chuyển (Move / Grab)',
    'prefs.action.rotate': 'Xoay (Rotate)',
    'prefs.action.scale': 'Thu phóng (Scale)',
    'prefs.action.focus': 'Canh khung đối tượng',
    'prefs.action.toggleEdit': 'Bật/Tắt chế độ Edit',
    'prefs.action.toggleSidebar': 'Ẩn/Hiện thanh bên (N-Panel)',
    'prefs.action.duplicate': 'Nhân bản vùng chọn',
    'prefs.action.deleteObj': 'Xóa vùng chọn',
    'prefs.action.commandPalette': 'Bảng lệnh nhanh',
    'prefs.action.quickFavorites': 'Mục yêu thích nhanh',
    'prefs.action.preferences': 'Mở Tùy chỉnh',
    'prefs.action.openProject': 'Mở dự án',
    'prefs.action.newProject': 'Tạo dự án mới',
    'prefs.shortcuts.reserved': 'Phím tắt hệ thống của trình duyệt không thể gán: ',
    'prefs.shortcuts.unbound': 'Chưa gán',
    'dv.viewport': 'Khung nhìn 3D',
    'dv.panels': 'Bảng công cụ',
    'dv.float': 'Tách thành cửa sổ nổi',
    'dv.dockBack': 'Gắn lại vào Dock',
    'dv.resetLayout': 'Đặt lại bố cục vùng làm việc',
    'panel.outliner': 'Cây cảnh (Outliner)',
    'panel.properties': 'Thuộc tính',
    'dock.assetBrowser': 'Kho tài nguyên',
    'ab.search': 'Tìm vật liệu, phong cảnh, cây cỏ, đạo cụ…',
    'ab.alignNormal': 'Xoay theo pháp tuyến bề mặt',
    'ab.alignNormalTip': 'Tự xoay vật thể thả vào theo pháp tuyến bề mặt tiếp xúc',
    'ab.localFolder': 'Thư mục cục bộ',
    'ab.localFolderTip': 'Chọn thư mục chứa tài nguyên 3D đã tải về để nhập 1 chạm',
    'ab.import': 'Nhập…',
    'ab.importTip': 'Nhập trực tiếp nhiều tệp 3D từ máy',
    'ab.creditsTip': 'Ghi công CC-BY và điều khoản bản quyền Fab',
    'ab.category': 'Danh mục:',
    'ab.statusHint': 'Nhấp đúp hoặc kéo thả vào Khung nhìn 3D để áp dụng ngay (Vật liệu PBR, Cây cỏ, HDRI, Cộng đồng).',
    'ab.statusOffline': 'Danh mục trực tuyến tạm ngoại tuyến. Tài nguyên cục bộ/Fab vẫn dùng được.',
    'prefs.footer.export': 'Xuất .hunger-prefs.json',
    'prefs.footer.import': 'Nhập .hunger-prefs.json',
    'prefs.footer.resetAll': 'Khôi phục mặc định',
    'prefs.footer.done': 'Xong',
    'prefs.status.imported': 'Đã nhập cấu hình tùy chỉnh.',
    'prefs.status.importError': 'Lỗi nhập cấu hình:',
    'prefs.status.reset': 'Đã khôi phục toàn bộ cài đặt mặc định.',

    // Themes
    'theme.studio-graphite': 'Studio Graphite',
    'theme.studio-graphite.desc': 'Tông xám trung tính cân bằng cho phiên làm việc dài',
    'theme.blender-classic': 'Blender Cổ điển',
    'theme.blender-classic.desc': 'Tông than Blender 4.x quen thuộc với điểm nhấn cam ấm',
    'theme.obsidian-high-contrast': 'Obsidian Tương phản cao',
    'theme.obsidian-high-contrast.desc': 'Nền đen sâu và viền sắc nét tăng độ đọc tối đa',
    'theme.daylight-studio': 'Studio Ánh sáng ngày',
    'theme.daylight-studio.desc': 'Giao diện sáng gọn cho phòng sáng và lớp học',

    // Navigation Personas
    'nav.blender-pro.title': 'Blender Pro',
    'nav.blender-pro.desc': 'MMB / Alt+LMB Xoay, Shift+MMB Trượt, LMB Quét chọn, G/R/S',
    'nav.industry-standard.title': 'Chuẩn Công nghiệp (Maya / Unity)',
    'nav.industry-standard.desc': 'Alt+LMB Xoay, Alt+MMB Trượt, Alt+RMB Thu phóng, W/E/R gizmo, F Canh khung',
    'nav.laptop-trackpad.title': 'Bàn di chuột Laptop',
    'nav.laptop-trackpad.desc': 'Hai ngón tay Trượt/Xoay không cần chuột giữa, Space+Kéo để Trượt, Chụm Zoom',
    'nav.creator-simple.title': 'Sáng tạo / Đơn giản',
    'nav.creator-simple.desc': 'Chuột trái Xoay, Chuột phải Trượt, B Quét chọn',

    // Command Palette & Quick Favorites
    'cmd.paletteTitle': 'Bảng lệnh nhanh',
    'cmd.searchPlaceholder': 'Nhập tên lệnh hoặc phím tắt...',
    'cmd.empty': 'Không có lệnh nào phù hợp.',
    'cmd.frequent': 'Thường dùng',
    'cmd.usedPrefix': 'Đã dùng',
    'cmd.favoritesTitle': 'Mục yêu thích nhanh',
    'cmd.favoritesEmpty': 'Chưa ghim lệnh yêu thích nào.',
    'cmd.manageAll': 'Tìm tất cả lệnh (Ctrl+K)',
    'cmd.pinFavorite': 'Ghim vào Yêu thích nhanh (Q)',
    'cmd.unpinFavorite': 'Bỏ ghim khỏi Yêu thích nhanh',

    // Inspector Simple / Pro & Pinning
    'insp.modeLabel': 'Chế độ',
    'insp.simple': 'Đơn giản',
    'insp.pro': 'Chuyên sâu',
    'insp.pinnedTitle': 'Thuộc tính đã ghim',
    'insp.pinProperty': 'Ghim lên đầu',
    'insp.unpinProperty': 'Bỏ ghim thuộc tính',
    'insp.switchToPro': 'Chuyển sang Pro để xem tùy chọn nâng cao',
    'insp.proHiddenHint': 'Các bảng kỹ thuật nâng cao đang ẩn ở chế độ Đơn giản.',
  },
};

// Selector -> translation key mapping for static Studio shell & panels
const SELECTOR_MAP = [
  ['#menu-file > .menu-btn', 'menu.file'],
  ['#menu-edit > .menu-btn', 'menu.edit'],
  ['#menu-add > .menu-btn', 'menu.add'],
  ['#menu-render > .menu-btn', 'menu.render'],
  ['#menu-help > .menu-btn', 'menu.help'],
  ['#btn-file-new > span:first-child', 'file.new'],
  ['#btn-file-open > span:first-child', 'file.open'],
  ['#btn-file-save > span:first-child', 'file.save'],
  ['#btn-file-save-wbs > span:first-child', 'file.saveWbs'],
  ['#btn-file-share > span:first-child', 'file.share'],
  ['#btn-file-cloud > span:first-child', 'file.cloud'],
  ['#btn-file-publish > span:first-child', 'file.publish'],
  ['#menu-file-import > .dropdown-item > span:first-child', 'file.import'],
  ['#menu-file-export > .dropdown-item > span:first-child', 'file.export'],
  ['#btn-render-png > span:first-child', 'file.renderPng'],
  ['#btn-render-transparent > span:first-child', 'file.renderTransparent'],
  ['#btn-file-render-animation > span:first-child', 'file.renderAnimation'],
  ['#btn-edit-undo > span:first-child', 'edit.undo'],
  ['#btn-edit-redo > span:first-child', 'edit.redo'],
  ['#btn-edit-duplicate > span:first-child', 'edit.duplicate'],
  ['#btn-edit-duplicate-linked > span:first-child', 'edit.duplicateLinked'],
  ['#btn-edit-batch-gpu > span:first-child', 'edit.batchGpu'],
  ['#btn-edit-delete > span:first-child', 'edit.delete'],
  ['#btn-edit-group > span:first-child', 'edit.group'],
  ['#btn-edit-ungroup > span:first-child', 'edit.ungroup'],
  ['#btn-render-viewport > span:first-child', 'render.viewport'],
  ['#btn-render-transparent-menu > span:first-child', 'render.transparent'],
  ['#btn-render-animation > span:first-child', 'render.animation'],
  ['#btn-render-pathtrace > span:first-child', 'render.pathtrace'],
  ['#btn-help-shortcuts > span:first-child', 'help.shortcuts'],
  ['#btn-help-ai > span:first-child', 'help.ai'],
  ['#btn-help-ai-settings > span:first-child', 'help.aiSettings'],
  ['#btn-help-lang > span:first-child', 'help.language'],
  ['#btn-help-feedback > span:first-child', 'help.feedback'],
  ['#btn-help-about > span:first-child', 'help.about'],
  ['.workspace-tab[data-workspace="motion"]', 'ws.motion'],
  ['.workspace-tab[data-workspace="layout"]', 'ws.layout'],
  ['.workspace-tab[data-workspace="viewport"]', 'ws.viewport'],
  ['#tab-workspace-advanced', 'ws.advanced'],
  ['.workspace-tab[data-workspace="modeling"]', 'ws.modeling'],
  ['.workspace-tab[data-workspace="scripting"]', 'ws.scripting'],
  ['.workspace-tab[data-workspace="ai"]', 'ws.ai'],
  ['#btn-beta-feedback', 'header.feedback'],
  ['#btn-dock-tabs-menu', 'dock.panels'],
  // Mocap / Motion workspace buttons & labels
  ['#btn-mocap-open-advanced', 'mocap.advancedTools'],
  ['#btn-mocap-full-pipeline > span', 'mocap.fullPipeline'],
  ['#btn-mocap-track > span', 'mocap.trackAi'],
  ['#btn-mocap-apply > span', 'mocap.applyModel'],
  ['#btn-mocap-cancel', 'mocap.cancel'],
  ['label[for="mocap-video-preset"]', 'mocap.sourceVideo'],
  ['#btn-mocap-load-preset', 'mocap.load'],
  ['label[for="mocap-target-character"]', 'mocap.targetChar'],
  ['#btn-mocap-refresh-targets', 'mocap.refresh'],
  ['label[for="mocap-engine-mode"]', 'mocap.engineMode'],
  ['label[for="mocap-model-tier"]', 'mocap.modelTier'],
  ['label[for="mocap-max-frames"]', 'mocap.captureRange'],
  ['label[for="mocap-frame-step"]', 'mocap.frameStep'],
  ['label[for="mocap-subject-mode"]', 'mocap.subjectMode'],
  ['.mp-chip[data-yaw="0"]', 'mocap.yawFront'],
  ['.mp-chip[data-yaw="-90"]', 'mocap.yawLeft'],
  ['.mp-chip[data-yaw="90"]', 'mocap.yawRight'],
  ['.mp-chip[data-yaw="180"]', 'mocap.yawBack'],
  ['label[for="mocap-render-format"]', 'mocap.format'],
  ['label[for="mocap-render-res"]', 'mocap.resolution'],
  ['label[for="mocap-render-fps"]', 'mocap.fps'],
  ['#btn-mocap-render', 'mocap.renderClip'],
  ['label[for="mocap-camera-preset"]', 'mocap.cameraAngle'],
  ['#btn-mocap-fit-camera', 'mocap.fitCamera'],
  ['#btn-mocap-export-glb', 'mocap.exportGlb'],
  ['#btn-mocap-export-bvh', 'mocap.exportBvh'],
  ['#btn-mocap-export-fbx', 'mocap.exportFbx'],
  ['#btn-pose-edit-toggle', 'mocap.enablePosing'],
  ['#btn-pose-edit-reset', 'mocap.rest'],
  ['#btn-pose-edit-mirror', 'mocap.mirror'],
  ['#btn-pose-edit-load-mocap', 'mocap.loadMocap'],
  ['#btn-pose-edit-export', 'mocap.exportPose'],
  ['#btn-pose-edit-bake', 'mocap.bake'],
  ['#cp-title', 'cp.title'],
];

const listeners = new Set();
let currentLang = detectInitialLang();
if (typeof document !== 'undefined' && document.documentElement) {
  document.documentElement.lang = currentLang;
}

export function normalizeLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'vi' || s.startsWith('vi-')) return 'vi';
  if (s === 'en' || s.startsWith('en-')) return 'en';
  return null;
}

function detectInitialLang() {
  try {
    if (typeof location !== 'undefined' && location.search) {
      const q = normalizeLang(new URLSearchParams(location.search).get('lang'));
      if (q) {
        try { localStorage.setItem(STORAGE_KEY, q); } catch (_) {}
        return q;
      }
    }
  } catch (_) {}
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = normalizeLang(localStorage.getItem(STORAGE_KEY));
      if (saved) return saved;
    }
  } catch (_) {}
  return 'en';
}

export function getLang() {
  return currentLang;
}

// Feature dictionaries register only when their UI chunk is requested.
export function registerLabels(namespace, entries) {
  for (const [id, [en, vi]] of Object.entries(entries)) {
    STRINGS.en[namespace + '.' + id] = en;
    STRINGS.vi[namespace + '.' + id] = vi;
  }
}

export function t(key, fallback = '') {
  const dict = STRINGS[currentLang] || STRINGS.en;
  if (Object.prototype.hasOwnProperty.call(dict, key)) return dict[key];
  if (Object.prototype.hasOwnProperty.call(STRINGS.en, key)) return STRINGS.en[key];
  return fallback || key;
}

export function setLang(nextLang, { persist = true, apply = true } = {}) {
  const normalized = normalizeLang(nextLang);
  if (!normalized) return currentLang;
  currentLang = normalized;
  if (persist) {
    try { localStorage.setItem(STORAGE_KEY, currentLang); } catch (_) {}
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = currentLang;
    if (apply) applyTranslations(document);
  }
  for (const fn of listeners) {
    try { fn(currentLang); } catch (_) {}
  }
  return currentLang;
}

export function toggleLang() {
  return setLang(currentLang === 'vi' ? 'en' : 'vi');
}

export function onLangChange(callback) {
  if (typeof callback !== 'function') return () => {};
  listeners.add(callback);
  return () => listeners.delete(callback);
}

function setTextKeepingChildElements(el, text) {
  if (!el) return;
  let updated = false;
  for (const node of el.childNodes) {
    if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) {
      node.nodeValue = ` ${text} `;
      updated = true;
      break;
    }
  }
  if (!updated) el.textContent = text;
}

export function applyTranslations(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function') return;

  if (typeof document !== 'undefined') {
    document.documentElement.lang = currentLang;
  }

  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key, el.textContent);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', t(key, el.getAttribute('title') || ''));
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key, el.getAttribute('placeholder') || ''));
  }
  for (const el of root.querySelectorAll('[data-i18n-aria]')) {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key, el.getAttribute('aria-label') || ''));
  }

  for (const [selector, key] of SELECTOR_MAP) {
    const el = root.querySelector(selector);
    if (el) el.textContent = t(key, el.textContent);
  }

  // Checkbox labels that contain an <input> plus a text node
  const checkboxLabels = [
    ['#mocap-sync-timeline', 'mocap.syncTimeline'],
    ['#mocap-show-overlay', 'mocap.skeleton2d'],
    ['#mocap-auto-align', 'mocap.autoAlign'],
    ['#mocap-ground-feet', 'mocap.floorContact'],
    ['#mocap-root-motion', 'mocap.rootMotion'],
    ['#mocap-foot-lock', 'mocap.footLock'],
    ['#mocap-track-hands', 'mocap.handsFingers'],
    ['#mocap-track-face', 'mocap.faceExpr'],
    ['#mocap-cam-comp', 'mocap.camComp'],
    ['#mocap-render-audio', 'mocap.includeAudio'],
    ['#mocap-auto-camera', 'mocap.autoCamera'],
    ['#mocap-follow-camera', 'mocap.followCamera'],
  ];
  for (const [inputSel, key] of checkboxLabels) {
    const input = root.querySelector(inputSel);
    if (input?.parentElement) {
      setTextKeepingChildElements(input.parentElement, t(key));
    }
  }

  const feedbackBtn = root.querySelector('#btn-beta-feedback');
  if (feedbackBtn) feedbackBtn.setAttribute('title', t('header.feedbackTitle'));

  const langBtn = root.querySelector('#btn-lang-toggle');
  if (langBtn) {
    langBtn.setAttribute('title', t('header.langTitle'));
    langBtn.setAttribute('data-lang', currentLang);
    for (const pill of langBtn.querySelectorAll('[data-lang-opt]')) {
      pill.classList.toggle('active', pill.getAttribute('data-lang-opt') === currentLang);
    }
  }

  if (typeof window !== 'undefined') {
    window.app?.dockviewWorkspace?.refreshTitles?.();
  }
}

export const __i18nInternals = {
  STORAGE_KEY,
  STRINGS,
  SELECTOR_MAP,
};
