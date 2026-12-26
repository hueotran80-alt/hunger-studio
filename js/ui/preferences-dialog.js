import {loadShell} from './shell-loader.js';
import * as defaultI18n from '../core/i18n.js';
import {
  userPreferences as defaultPrefs,
  THEME_IDS,
  DENSITY_IDS,
  NAV_PRESET_IDS,
  keyEventToCombo,
  isBrowserReservedCombo,
  formatKeyComboForPlatform,
} from '../core/user-preferences.js';

const ACTION_LABEL_KEYS = Object.freeze({
  move: 'prefs.action.move',
  rotate: 'prefs.action.rotate',
  scale: 'prefs.action.scale',
  focus: 'prefs.action.focus',
  toggleEdit: 'prefs.action.toggleEdit',
  toggleSidebar: 'prefs.action.toggleSidebar',
  duplicate: 'prefs.action.duplicate',
  deleteObj: 'prefs.action.deleteObj',
  commandPalette: 'prefs.action.commandPalette',
  quickFavorites: 'prefs.action.quickFavorites',
  preferences: 'prefs.action.preferences',
  openProject: 'prefs.action.openProject',
  newProject: 'prefs.action.newProject',
});

export class PreferencesDialog {
  constructor({userPreferences=defaultPrefs, keymapTools, app, i18n=defaultI18n}={}) {
    this.prefs=userPreferences;
    this.loadAddons=app?.getAddonManager ? ()=>app.getAddonManager() : undefined;
    this.navigate=id=>(keymapTools||app?.blenderProTools)?.setNavigationPreset?.(id,false);
    this.i18n=i18n;
  }

  async open(tab='appearance') {
    this.close();
    const ticket=this.ticket=Symbol();
    const shell=await loadShell();
    if(this.ticket!==ticket)return;
    this.dismiss=shell.preferences({
      prefs:this.prefs, navigate:this.navigate, combo:keyEventToCombo,
      isReserved:isBrowserReservedCombo, formatCombo:formatKeyComboForPlatform,
      actions:ACTION_LABEL_KEYS,
      themes:THEME_IDS, densities:DENSITY_IDS, presets:NAV_PRESET_IDS,
      vi:this.i18n.getLang()==='vi', language:this.i18n.setLang, t:this.i18n.t,
      loadAddons:this.loadAddons,
      tab:['navigation','shortcuts','addons'].includes(tab)?tab:'appearance',
    },()=>{this.dismiss=null});
  }
  close(){ this.ticket=null; this.dismiss?.(); }
  isOpen(){ return !!this.dismiss; }
  toggle(tab){ return this.isOpen()?this.close():this.open(tab); }
  dispose(){ this.close(); }
}
export default PreferencesDialog;
