const questionnaireGroups = [
  ['第一部分｜基本資料', [
    '時間戳記', '電子郵件地址', '在報名前', '請問怎麼稱呼', '稱呼', '姓名', '暱稱', '聯絡電話', '手機',
    '居住地區', '年齡', '星座', '職業', '可辨識的個人臉照',
  ]],
  ['第二部分｜音樂與合唱經歷', [
    '目前自我認知的聲部', '您目前的視譜能力', '是否有合唱團相關經驗', '是否曾學習過樂器',
    '是否有音樂演出或伴奏經驗', '本次徵選預備演唱自選曲',
  ]],
  ['第三部分｜對G大調的認識', [
    '如何得知本團的招生訊息', '過去是否聽過本團的演出或影音', '加入本團',
  ]],
  ['第四部分｜團練與參與意願', ['本團固定團練時間', '演出多為', '本團成員包含',
    '其它想讓我們知道', '其他想讓我們知道']],
];

function questionnaireSections(entries, getLabel) {
  const fields = entries.map(entry => ({ entry, label: getLabel(entry).normalize('NFKC').replace(/\s+/g, '') }));
  const remaining = new Set(fields);
  const sections = questionnaireGroups.map(([title, prefixes]) => {
    const matches = prefixes.flatMap(prefix => fields.filter(field => {
      if (!remaining.has(field) || !field.label.startsWith(prefix)) return false;
      remaining.delete(field);
      return true;
    }));
    return [title, matches.map(({ entry }) => entry)];
  });
  if (remaining.size) sections.push(['其他匯入欄位', Array.from(remaining, ({ entry }) => entry)]);
  return sections;
}

function supplementSection(content) {
  const section = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = '第五部分｜現場補充資訊';
  section.className = 'questionnaire-supplement';
  section.append(summary, content);
  return section;
}

function renderQuestionnaire(answers, supplement, { openFirst = false, openIndex = null } = {}) {
  const container = document.createElement('div');
  container.className = 'questionnaire';
  if (!answers.length) {
    const empty = document.createElement('p');
    empty.textContent = '目前沒有可查閱的問卷欄位。';
    container.append(empty);
    if (supplement) container.append(supplement);
    return container;
  }
  const defaultOpenIndex = openIndex ?? (openFirst ? 0 : null);
  const sections = questionnaireSections(answers, ([question]) => question);
  for (const [index, [title, entries]] of sections.entries()) {
    const section = document.createElement('details');
    section.open = defaultOpenIndex === index;
    const summary = document.createElement('summary');
    summary.textContent = title;
    const list = document.createElement(entries.length ? 'dl' : 'p');
    if (!entries.length) list.textContent = '這部分沒有可查閱的欄位。';
    for (const [question, answer] of entries) {
      const term = document.createElement('dt');
      term.textContent = question;
      const value = document.createElement('dd');
      value.textContent = answer || '—';
      list.append(term, value);
    }
    section.append(summary, list);
    container.append(section);
    if (supplement && index === questionnaireGroups.length - 1) container.append(supplement);
  }
  return container;
}
