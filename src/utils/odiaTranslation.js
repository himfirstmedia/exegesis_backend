// Some machine translations insert a source word in place of an Odia
// vowel sign. Match only known broken word forms, not arbitrary Latin text.
export function repairOdia(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/ଦ daily ନିକ/gi, 'ଦୈନିକ')
    .replace(/ଦ daily ନନ୍ଦିନ/gi, 'ଦୈନନ୍ଦିନ')
    .replace(/(ଯେ)?କ [a-z]+ ଣସି/gi, '$1କୌଣସି')
    .replace(/ପ (?:read|reading|unread) ଼?(?=[ିୀୁୂୋନ])/gi, 'ପଢ଼')
    .replace(/ବ al କଳ୍ପିକ/gi, 'ବୈକଳ୍ପିକ')
    .replace(/(ଅ)?ବ val(?:id)? ଧ/gi, '$1ବୈଧ')
    .replace(/ପୁନ (?:et|res|reset) ସେଟ୍/gi, 'ପୁନଃସେଟ୍')
    .replace(/ପୁନ (?:ry|retry) ଚେଷ୍ଟା/gi, 'ପୁନଃଚେଷ୍ଟା')
    .replace(/ମ basic ଳିକ/gi, 'ମୌଳିକ')
    .replace(/ବିଶ୍ believe ାସ/gi, 'ବିଶ୍ୱାସ')
    .replace(/ବୁ understand ି/gi, 'ବୁଝି')
    .replace(/ବ feature ଶିଷ୍ଟ୍ୟ/gi, 'ବୈଶିଷ୍ଟ୍ୟ');
}
