/**
 * Typed UI dictionary. Every locale module must provide exactly these
 * keys (the compiler enforces parity). To add a language: copy
 * locales/en.ts, translate it, and register it in strings.ts +
 * language.ts. User content (artist names, bios, artwork titles) is
 * never translated through this system.
 */
export interface Strings {
  page: { title: string; description: string };
  /** BCP-47 tag for narration voice selection. */
  speech: string;
  language: { group: string };
  nav: {
    artists: string;
    access: string;
    help: string;
    entering: string;
    loadError: string;
    emptyMuseum: string;
    previewHidden: string;
    previewRoom: string;
    /** Direct room link (/room/<slug>) for a hidden/unknown room. */
    roomUnavailable: string;
    roomUnavailableClose: string;
  };
  /** Share-this-room block in the panel (copy / WhatsApp / Telegram /
   *  phone share sheet / QR) for the direct room link. */
  share: {
    title: string;
    lead: string;
    linkLabel: string;
    copy: string;
    copied: string;
    copyFailed: string;
    whatsapp: string;
    telegram: string;
    native: string;
    nativeHelp: string;
    nativeFallbackCopied: string;
    openRoom: string;
    showQr: string;
    hideQr: string;
    qrAlt: (url: string) => string;
    downloadQr: string;
    hiddenWarning: string;
    messageWithTitle: (exhibition: string, artist: string) => string;
    messageArtistOnly: (artist: string) => string;
    shareTitleWithTitle: (exhibition: string, artist: string) => string;
    shareTitleArtistOnly: (artist: string) => string;
  };
  /** "Follow us" social buttons (navbar, event popup, help). */
  social: {
    follow: string;
    followOn: (network: string, handle: string) => string;
    followAria: (network: string, handle: string) => string;
  };
  help: {
    title: string;
    move: string;
    look: string;
    rooms: string;
    artworks: string;
    map: string;
    back: string;
  };
  directory: { title: string; lead: string; back: string };
  room: {
    caption: (index: number, total: number, title: string) => string;
    previousSign: (index: number, title: string) => string;
    nextSign: (index: number, title: string) => string;
    map: string;
    expandMap: string;
    closeMap: string;
    closeMapLabel: string;
    works: string;
    you: string;
    rope: string;
    mapKeys: string;
  };
  artwork: {
    unknownArtist: string;
    audioGuide: string;
    circa: (years: string) => string;
  };
  card: {
    label: string;
    more: string;
    less: string;
    enterKey: string;
    startTour: string;
    tourNote: (stops: number) => string;
    view: string;
    image: (source: string) => string;
    buyOn: (marketplace: string) => string;
    sold: string;
    close: string;
    tapForDetails: string;
    clickForDetails: string;
    about: string;
  };
  aim: { tourNear: string; tourFar: string; viewNear: string };
  /** First-visit touch onboarding overlay (mobile walk/look gestures). */
  onboarding: {
    walkLabel: string;
    walk: string;
    look: string;
    tapArtwork: string;
    dismiss: string;
    next: string;
    skip: string;
    stepOf: (step: number, total: number) => string;
    label: string;
  };
  hint: { title: string; help: string; escBefore: string; escAfter: string };
  /** Temporary in-person event promotion (announcement bar + popup). */
  event: {
    barText: string;
    barTextShort: string;
    register: string;
    dismissBar: string;
    popupLabel: string;
    popupTitle: string;
    popupArtists: string;
    popupWhen: string;
    popupWhere: string;
    popupFree: string;
    notNow: string;
    closePopup: string;
    closeCheckout: string;
  };
  tour: {
    label: string;
    tooFar: string;
    previous: string;
    previousLabel: string;
    next: string;
    nextLabel: string;
    exit: string;
    exitLabel: string;
    pause: string;
    pauseLabel: string;
    restart: string;
    restartLabel: string;
    resume: string;
    resumeLabel: string;
  };
  viewer: {
    label: string;
    tooFar: string;
    zoomOut: string;
    zoomIn: string;
    close: string;
    showInfo: string;
    hideInfo: string;
    touchHint: string;
    desktopHint: string;
  };
  /** Access / panel strings (login, invite, role headings). */
  panel: {
    accessTitle: string;
    signInTitle: string;
    signInLead: string;
    email: string;
    password: string;
    signIn: string;
    captchaNote: string;
    captchaExpired: string;
    captchaError: string;
    captchaFailed: string;
    captchaUnavailable: string;
    welcomeBack: (name: string) => string;
    inviteTitle: string;
    inviteLead: string;
    name: string;
    inviteEmail: string;
    newPassword: string;
    createAccount: string;
    accountCreated: (name: string) => string;
    artistPanel: string;
    adminPanel: string;
    openMuseum: string;
    logOut: string;
    artistRole: (room: string) => string;
    adminRole: string;
    myRoom: (name: string) => string;
    noRoomAssigned: string;
    noRoomHang: string;
  };
  /** Panel strings for the storage gauge, limits and price/buy fields. */
  admin: {
    storageTitle: string;
    refresh: string;
    checkingStorage: string;
    storageCheckFailed: (error: string) => string;
    usedOf: (used: string, limit: string) => string;
    percentUsed: (percent: string, backend: string) => string;
    uploadedImages: (count: number) => string;
    checkedAt: (when: string) => string;
    storageOk: string;
    storageWarningKv: string;
    storageCriticalKv: string;
    storageWarningOther: string;
    limitsTitle: string;
    limitsLead: string;
    limitsLoadFailed: string;
    globalMaxArtworks: string;
    globalMaxUpload: (cap: number) => string;
    saveGlobalLimits: string;
    limitsCapNote: (cap: number) => string;
    globalLimitsSaved: string;
    paintingsOf: (count: number, limit: number, mb: number) => string;
    overrideArtworks: string;
    overrideUpload: string;
    globalPlaceholder: (value: string) => string;
    saveArtistLimits: string;
    artistLimitsSaved: (name: string) => string;
    yourLimits: (count: number, limit: number, mb: number) => string;
    priceLabel: string;
    currencyLabel: string;
    currencyOption: (code: string) => string;
    purchaseLinkLabel: string;
    purchaseLinkHelp: string;
    purchaseLinkInvalid: string;
    marketplaceDetected: (name: string) => string;
    siteDetected: (domain: string) => string;
    buyOn: (marketplace: string) => string;
    uploadImageLabel: (mb: number) => string;
    exhibitionTitleLabel: string;
    exhibitionTitleHelp: string;
    saveExhibitionTitle: string;
    techniqueLabel: string;
    techniquePlaceholder: string;
    dateLabel: string;
    datePlaceholder: string;
    descriptionLabel: string;
    roomPublished: string;
    roomHidden: string;
    publishRoom: string;
    hideRoom: string;
    roomHiddenNote: string;
    newRoomHiddenNote: string;
    roomStatusSaved: (name: string, published: boolean) => string;
    previewRoom: string;
    artistPhotoLabel: string;
    artistPhotoHelp: string;
    uploadArtistPhoto: string;
    removeArtistPhoto: string;
    artistPhotoSaved: string;
    artistPhotoRemoved: string;
    artistPhotoAlt: (name: string) => string;
    soldLabel: string;
    soldHelp: string;
  };
}

export const plural = (value: number, one: string, many: string): string =>
  `${value} ${value === 1 ? one : many}`;
