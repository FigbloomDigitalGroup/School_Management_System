import { dow, type Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Classroom: homework for every class that holds learners (a few items per subject, spread over the term and falling on a day
 * the class has that subject in its timetable), and learning materials that need no uploaded file (a link, or notes written
 * in the description; the guard refuses /storage). Learners' hand-ins are not made: marking homework done is a learner's or
 * a parent's own action and needs their accounts, which the demo never creates.
 *
 * Re-runnable: homework is matched on class + subject + title, materials on title; nothing already there is edited. A
 * material that was made but not yet published (and is not meant to stay a draft) is published on the next run.
 */

type HandIn = "paper" | "in_person" | "upload";
/** [title, instructions, minutes, what the child needs, how it is handed in (default: the exercise book)] */
type Hw = [title: string, body: string, minutes: number, needs?: string[], handIn?: HandIn];

/** Homework by subject code (each code belongs to one level of the school, so to one class here). Items run from early to late in the term. */
const HOMEWORK: Record<string, Hw[]> = {
  // ------------------------------------------------------------------ PP2 Sunflower
  "PP-MATH": [
    ["Counting and matching 1 to 20", "Count 20 bottle tops, beans or small stones at home. Put them in groups of 5 and say the numbers aloud as you count. Then draw 10 things in your book and write the number beside them.", 15, ["20 bottle tops, beans or small stones"]],
    ["Shapes around our home", "Find 3 things at home that look like a circle, a square and a triangle. Draw each one in your book and colour the shapes. Tell your teacher what you found.", 15, ["Crayons"]],
  ],
  "PP-LANG": [
    ["The sounds s, a, t and p", "Say the sounds s, a, t and p with a grown-up. Trace each letter in your book and say one word that starts with each sound.", 15, ["Pencil"]],
    ["Tell a story from the picture", "Look at the picture story in your homework book. Tell it to someone at home in three parts: the beginning, the middle and the end. Your teacher will ask you to tell it in class.", 15, [], "in_person"],
  ],
  "PP-ENV": [
    ["Clean hands, safe water", "Draw a picture of how you wash your hands with soap and clean water. Show someone at home when and why we wash our hands.", 15, ["Crayons"]],
  ],
  "PP-PCA": [
    ["Make an animal from waste materials", "Make an animal from clean waste materials such as cartons, bottle tops or old newspaper. Bring it to school on Monday and show the class.", 30, ["Clean waste materials", "Flour paste or glue"], "in_person"],
  ],
  "PP-REL": [
    ["God made everything", "Draw your favourite thing that God made. Say a short thank-you prayer for it with someone at home.", 15, ["Crayons"], "in_person"],
  ],

  // ------------------------------------------------------------------ Grade 3 Acacia
  "LP-MATH": [
    ["Addition and subtraction up to 100", "Do the 10 sums on page 12 of your Mathematical Activities book. Use a number line or counters to check at least three of them. Write each answer as a full number sentence, for example 45 + 20 = 65.", 25, ["Counters, beans or bottle tops"]],
    ["Counting money: coins and notes", "Use the pictures of KSh 5, 10, 20 and 50 coins in your book. Show three different ways to make KSh 60 and draw the coins you chose.", 25, ["Pencil and crayons"]],
    ["Multiplication as repeated addition", "Write 3 + 3 + 3 + 3 as a multiplication sentence. Do the same for the 2 times table and the 5 times table up to 5 x 10. Learn the 5 times table by heart for Monday.", 30],
    ["Telling the time: o'clock and half past", "Draw clock faces for 7 o'clock, half past 8, 12 o'clock and half past 3. Under one of them write what you do at that time.", 25, ["Pencil and ruler"]],
  ],
  "LP-ENG": [
    ["Reading: A visit to the market", "Read the story 'A visit to the market' aloud to someone at home. Write three new words you learnt and use each one in a sentence of your own.", 25, ["Your reader"]],
    ["Writing about my family", "Write five sentences about your family. Begin each sentence with a capital letter and end it with a full stop. Draw your family under your writing.", 30, ["Crayons"]],
    ["Action words (verbs)", "Underline all the action words in the 8 sentences on the worksheet. Then write four sentences of your own using the words run, jump, cook and sing.", 20],
  ],
  "LP-ENV": [
    ["Plants we eat", "Name five plants that we eat and say which part we eat: the leaf, the root, the fruit or the seed. Draw two of them and label the part we eat.", 25, ["Crayons"]],
    ["Keeping our school clean", "Write down 4 things you can do to keep your classroom and the school compound clean. Draw yourself doing one of them.", 20, ["Crayons"]],
    ["Weather this week", "For five days, look at the sky each morning and draw the weather in your weather chart: sunny, cloudy or rainy. Tell the class what you saw on Friday.", 20, ["Weather chart", "Crayons"], "in_person"],
  ],
  "LP-KIS": [
    ["Salamu na familia yangu", "Andika sentensi tano kuhusu familia yako kwa Kiswahili. Tumia maneno baba, mama, kaka, dada na bibi. Chora familia yako.", 25, ["Penseli na rangi"]],
    ["Soma hadithi fupi: Sungura mjanja", "Soma hadithi 'Sungura mjanja' kwa sauti nyumbani. Andika majina ya wanyama watatu uliowapata kwenye hadithi.", 25, ["Kitabu cha hadithi"]],
  ],
  "LP-MCA": [
    ["Make a musical shaker", "Make a shaker from a small clean plastic bottle and some dry beans. Bring it to school on Friday and be ready to play it for the class.", 30, ["Small clean plastic bottle", "Dry beans or small stones"], "in_person"],
  ],
  "LP-REL": [
    ["Sharing and kindness", "Draw one way you can share with others at home or at school. Write one sentence under your picture.", 20, ["Crayons"]],
  ],

  // ------------------------------------------------------------------ Grade 5 Baobab
  "UP-MATH": [
    ["Place value up to millions", "Exercise 1.3: write the number words and the place value of the underlined digit in questions 1 to 10. Then write the largest and the smallest 6-digit number you can make with the digits 3, 0, 7, 5, 9 and 2.", 35],
    ["Fractions: equivalent fractions", "Exercise 3.1: find three equivalent fractions for 1/2, 2/3 and 3/4 and show the multiplication you used each time. Shade fraction strips to prove one of them.", 35, ["Ruler", "Coloured pencils"]],
    ["Perimeter of squares and rectangles", "Measure the length and width of your exercise book, your desk top and the classroom door. Work out the perimeter of each one and record your results in a table with your working.", 40, ["Ruler or tape measure"]],
    ["Revision: end-of-term Mathematics", "Do the revision questions on whole numbers, fractions and measurement on pages 98 to 100. Mark yourself with the answer guide and write down the questions you got wrong so we can go over them.", 45],
  ],
  "UP-ENG": [
    ["Composition: My best day at school", "Write a composition of about 120 words called 'My best day at school'. Plan first with a beginning, a middle and an end. Check your spelling and punctuation before you hand it in.", 40],
    ["Grammar: adjectives and adverbs", "On the worksheet, circle the adjectives and underline the adverbs in the 10 sentences. Then write 5 sentences of your own that each use an adjective and an adverb.", 30],
    ["Reading comprehension: The boy who saved the village", "Read the passage in Unit 7 twice, then answer the eight questions in full sentences. Underline the part of the passage that helped you with question 6.", 35],
  ],
  "UP-SCT": [
    ["Parts of a flower", "Look carefully at a flower from home or the school compound (do not pick flowers from public places). Draw it and label the petals, sepals, stamens and pistil.", 35, ["A flower to look at", "Pencil and ruler"]],
    ["Soil in our area", "Collect a small handful of soil from home. Say whether it feels sandy, clay or loam, describe its colour, and write 5 sentences about what you noticed when you wet it and when it was dry.", 30, ["A small handful of soil in a clean container"]],
    ["Simple machines at home", "Find three simple machines at home, such as scissors, a wheelbarrow or a spade. Say whether each one is a lever, a wheel and axle or an inclined plane, and what job it makes easier.", 35],
  ],
  "UP-KIS": [
    ["Insha: Safari ya shule", "Andika insha ya aya tatu kuhusu safari ya shule uliyoifurahia. Eleza ulikwenda wapi, ulifanya nini na ulijifunza nini.", 40],
    ["Viwakilishi vya nafsi", "Tumia viwakilishi vya nafsi (mimi, wewe, yeye, sisi, ninyi, wao) kujaza sentensi 10 kwenye karatasi ya kazi. Kisha andika sentensi tano zako mwenyewe.", 30],
  ],
  "UP-SST": [
    ["Our county on the map", "Draw a simple map of our county. Mark the neighbouring counties, the main town and one river or lake. Use a key for your symbols and give your map a title.", 40, ["Ruler", "Coloured pencils"]],
  ],
  "UP-CRE": [
    ["The parable of the sower", "Read Luke 8:4-15 with an adult. In your own words, write what each kind of soil stands for and one lesson it teaches us.", 30, ["Your Bible"]],
  ],
  "UP-AGN": [
    ["Plan a kitchen garden", "Draw a plan of a small kitchen garden (a sack or a small plot) showing which vegetables you would plant and why, for example sukuma wiki, spinach and onions. List what you would need to start.", 35, ["Ruler", "Coloured pencils"]],
  ],
  "UP-CAS": [
    ["Design a poster: Keep Kenya clean", "Design an A4 poster with a short slogan about keeping our environment clean. Use bright colours and one clear picture. Posters will be shown on the class wall.", 40, ["A4 paper or manila card", "Coloured pencils"]],
  ],

  // ------------------------------------------------------------------ Grade 8 Cedar
  "JS-MATH": [
    ["Integers: operations on the number line", "Exercise 2.2: do questions 1 to 15. Show each step when you add and subtract negative integers, then do the word problems on temperature and height above sea level.", 40],
    ["Algebra: simplifying expressions", "Simplify the 12 expressions on the worksheet by collecting like terms, then expand 5 brackets. Check two of your answers by substituting x = 2.", 40],
    ["Ratio and proportion", "A school bought exercise books and pens in the ratio 7 : 3 and 60 items altogether. Work out how many of each it bought. Then do Exercise 4.3, questions 5 to 12, on sharing in a given ratio.", 45, ["Calculator"]],
    ["Revision: Term 3 Mathematics", "Attempt revision paper 3 (pages 120 to 122) without your textbook. Mark it with the guide and list your three weakest topics so we can revise them together.", 60],
  ],
  "JS-ENG": [
    ["Formal letter to the head teacher", "Write a formal letter to the head teacher asking permission to start a recycling club. Use the correct format: address, date, salutation, subject line and closing.", 40],
    ["Comprehension: the passage on pages 54 and 55", "Read the passage and answer questions 1 to 10 in full sentences. Explain two of the figures of speech in your own words.", 35],
    ["Grammar: reported speech", "Change the 12 sentences on the worksheet from direct to reported speech. Pay attention to the tense and the pronouns.", 30],
  ],
  "JS-ISC": [
    ["Separating mixtures", "Name the best method for separating sand from water, salt from water and iron filings from sand. Draw labelled apparatus for filtration and for evaporation.", 35, ["Ruler", "Pencil"]],
    ["Plant and animal cells", "Draw a plant cell and an animal cell side by side. Label at least six parts and write one function for each part.", 40, ["Pencil", "Coloured pencils"]],
    ["Force and motion: speed", "Solve the 8 speed problems on the worksheet using speed = distance / time. Write the units in every answer.", 35, ["Calculator"]],
  ],
  "JS-KIS": [
    ["Barua rasmi", "Andika barua rasmi kwa mkuu wa shule ukiomba ruhusa ya kuanzisha klabu ya Kiswahili. Zingatia muundo sahihi wa barua rasmi.", 40],
    ["Ngeli za nomino", "Andika sentensi kumi zinazoonyesha ngeli za A-WA, U-I na KI-VI. Pigia mstari nomino na kitenzi katika kila sentensi.", 35],
  ],
  "JS-SST": [
    ["Rights and responsibilities of a citizen", "List five rights and five responsibilities of a Kenyan citizen. Choose one right and explain it with an example from your school.", 35],
    ["Map work: Eastern Africa", "On the outline map of Eastern Africa, mark and name the countries that border Kenya, Lake Victoria, Mount Kilimanjaro and the Indian Ocean. Add a key.", 40, ["Outline map", "Coloured pencils"]],
  ],
  "JS-CRE": [
    ["The Ten Commandments in our lives today", "Read Exodus 20:1-17 and choose three commandments. Explain how each one guides the way we treat our neighbours today.", 35, ["Your Bible"]],
  ],
  "JS-AGN": [
    ["Crop rotation on a small farm", "Plan a three-season crop rotation for a half-acre plot. Show which crop follows which and explain how rotation helps the soil and reduces pests.", 40],
  ],
  "JS-PTS": [
    ["Safety rules in the workshop", "Make a poster showing five workshop safety rules, for example protective clothing, a tidy bench and handling sharp tools. Draw and label each rule.", 40, ["A3 paper or manila card", "Markers"]],
  ],
  "JS-BST": [
    ["Needs and wants: a family budget", "Prepare a simple monthly budget for a family with an income of KSh 30,000. Separate needs from wants, and show how much the family saves.", 40, ["Calculator"]],
  ],
  "JS-CAS": [
    ["A traditional Kenyan dance", "Choose a traditional dance from any Kenyan community. Write 8 lines about its costume, instruments and when it is performed. Be ready to show the basic steps in class.", 40, [], "in_person"],
  ],

  // ------------------------------------------------------------------ Grade 10 Fig
  "SS-MATH": [
    ["Quadratic equations: factorisation", "Exercise 1.4, questions 1 to 12: solve the quadratic equations by factorisation. Show the factor pairs you tried and check each pair of roots by substitution.", 45],
    ["Indices and logarithms", "Exercise 2.1, questions 4 to 15: simplify the expressions using the laws of indices. Work out three of them using logarithms.", 45, ["Scientific calculator"]],
    ["Coordinate geometry: gradient and equation of a line", "Find the gradient and the equation of the line through each pair of points on the sheet. Plot two of the lines on graph paper.", 45, ["Graph paper", "Ruler"]],
    ["Revision: Term 3 Mathematics", "Attempt Paper 2 of the mock exam under timed conditions (1 hour 30 minutes). Hand in your working with your answers.", 90, ["Scientific calculator"]],
  ],
  "SS-ENG": [
    ["Essay: phones in school", "Write a 350-word argumentative essay on 'Learners should be allowed to carry mobile phones to school'. Give both sides before your conclusion.", 60],
    ["Set text: how the author builds a character", "Choose one major character from the set text and write 300 words on how the author builds that character. Quote at least three lines to support your points.", 50, ["Your set text"]],
    ["Summary writing practice", "Summarise the passage on page 82 in 80 words, in your own words. Write your word count at the bottom.", 40],
  ],
  "SS-PHY": [
    ["Velocity-time graphs", "Exercise 3.2: plot the velocity-time graph from the data table and use it to find the acceleration and the distance travelled. Attach your graph paper.", 50, ["Graph paper", "Ruler", "Calculator"]],
    ["Pressure in liquids", "Answer the structured questions on page 64. Calculate the pressure at a depth of 12 m in water, using g = 10 N/kg and a density of 1000 kg/m3.", 40, ["Calculator"]],
  ],
  "SS-BIO": [
    ["Cell division: mitosis and meiosis", "Draw and label the stages of mitosis. Then make a table comparing mitosis and meiosis with at least five differences.", 50, ["Pencil", "Ruler"]],
    ["Report: the starch test on a leaf", "Write up the leaf starch test practical: aim, apparatus, method, results and conclusion. Include a labelled diagram of your set-up.", 45],
  ],
  "SS-CHE": [
    ["The mole: calculations", "Work out the number of moles, the mass and the number of particles for the 10 substances in the table. Use the relative atomic masses on the periodic table provided.", 50, ["Calculator", "Periodic table"]],
    ["Acids, bases and salts", "Write balanced equations for the reactions of hydrochloric acid and sulphuric acid with sodium hydroxide and potassium hydroxide. Name the salts that form.", 40],
  ],
  "SS-KIS": [
    ["Methali na maana zake", "Andika methali kumi pamoja na maana zake. Eleza kwa sentensi mbili umuhimu wa methali katika jamii.", 40],
    ["Insha ya mjadala: simu shuleni", "Andika insha ya maneno 300 kuhusu faida na hasara za wanafunzi kuwa na simu za mkononi shuleni.", 50],
  ],
  "SS-GEO": [
    ["Planning a fieldwork study: soil erosion", "Write the aim, two hypotheses and the methods for a study of soil erosion in and around the school compound. List the tools you will need and the dangers to avoid.", 45],
    ["Sketch map of Kenya's physical features", "Draw a sketch map of Kenya and mark the Rift Valley, Mount Kenya, Lake Victoria, Lake Turkana and the Tana River. Add a key and a title.", 45, ["Ruler", "Coloured pencils"]],
  ],
  "SS-HIS": [
    ["The rise of African nationalism in Kenya", "Write short notes on three causes of the rise of African nationalism in Kenya after 1945. Name one organisation or leader for each cause.", 45],
  ],
  "SS-CRE": [
    ["Making moral decisions", "Write a one-page reflection on how a Christian should respond when a friend asks them to help cheat in an exam. Use at least one Bible passage.", 35, ["Your Bible"]],
  ],
  "SS-CSC": [
    ["Algorithms and flowcharts", "Draw a flowchart for a program that finds the largest of three numbers, then write the pseudocode. Test it with two sets of numbers and photograph your work to hand in.", 45, ["Ruler", "Phone or school tablet to photograph your work"], "upload"],
  ],
  "SS-BST": [
    ["Start-up costs: a small cyber cafe", "Prepare a simple start-up budget for a cyber cafe with a capital of KSh 200,000. List the fixed and variable costs, and say how long it would take to recover the money.", 50, ["Calculator"], "upload"],
    ["Book-keeping: the cash book", "Record the 15 transactions on the sheet in a two-column cash book and balance it. Show the discount allowed and received.", 45, ["Ruler"]],
  ],
};

const HELP = [
  "Let your child tell you what to do first, then watch them try. Praise the effort, and ask them to explain their answer.",
  "Do it together at a quiet time, away from the television. Keep it short and stop when your child is tired.",
  "Ask your child to show you how they got the answer. Use things at home (beans, bottle tops, a ruler) to make it real.",
];
const AVOID = [
  "Please do not do it for your child or rub out their mistakes. The teacher needs to see what they can do on their own.",
  "Avoid long sessions or scolding about neatness. Short and happy is best at this age.",
];
const ABOUT = [
  "Short practice of what your child learnt in class this week.",
  "A little practice to help what was learnt in class stay in mind.",
  "Practice for this week's lessons; no new ideas, just what we have already done together.",
];

/** [title, description (notes written here when there is no link), link (https) or null, subject code or null for the whole school, published] */
type Material = [title: string, description: string, url: string | null, code: string | null, published: boolean];
const MATERIALS: Material[] = [
  ["Forces and motion: PhET simulations", "Free interactive simulations of forces, motion and energy. Try 'Forces and Motion: Basics' and 'Projectile Motion' before the revision lessons and note one thing that surprised you. Works in any browser.", "https://phet.colorado.edu/", "SS-PHY", true],
  ["Cell division: video lessons and practice", "Short video lessons and practice questions on the cell cycle, mitosis and meiosis. Watch one lesson, then try the practice questions without notes.", "https://www.khanacademy.org/science/biology", "SS-BIO", true],
  ["Revision notes: the mole concept", "1. One mole of any substance contains 6.02 x 10^23 particles.\n2. Moles = mass (g) / relative formula mass.\n3. Moles = number of particles / 6.02 x 10^23.\n4. For gases at room temperature and pressure, one mole occupies 24 dm3.\nWorked example: how many moles are in 36 g of water? Mr of water = 18, so moles = 36 / 18 = 2 mol.\nTip: write the formula first, then substitute, then check the units.", null, "SS-CHE", true],
  ["Formula sheet: quadratics, indices and logarithms", "Quadratics: for ax2 + bx + c = 0, x = (-b +/- the square root of (b2 - 4ac)) / 2a.\nIndices: a^m x a^n = a^(m+n); a^m / a^n = a^(m-n); (a^m)^n = a^(mn); a^0 = 1.\nLogarithms: log(xy) = log x + log y; log(x/y) = log x - log y; log(x^n) = n log x.\nKeep this sheet in the front of your Mathematics book.", null, "SS-MATH", true],
  ["Introduction to programming: practice tasks", "Free beginner lessons and puzzles that teach the ideas behind algorithms and loops. Start with the first course on the page and finish at least two lessons before the next computer lesson.", "https://code.org/", "SS-CSC", true],
  ["GeoGebra: graphs and geometry", "A free graphing and geometry tool. Use it to plot the lines and curves from your homework and check your own answers. It also works on a phone.", "https://www.geogebra.org/", "JS-MATH", true],
  ["Revision notes: separating mixtures", "Filtration separates an insoluble solid from a liquid (sand and water).\nEvaporation separates a dissolved solid from a liquid (salt from salt water).\nDistillation separates two liquids with different boiling points.\nA magnet separates magnetic from non-magnetic solids (iron filings from sand).\nDecanting and sieving separate a solid from a liquid or from a smaller solid. Always say WHY a method works, not just its name.", null, "JS-ISC", true],
  ["Formal letter: a checklist", "Sender's address and the date at the top right. Receiver's title and address on the left. A salutation: Dear Sir or Madam. A subject line in capitals and underlined. A short opening, one paragraph for each point, a polite closing. End with Yours faithfully and sign. Read it aloud once before you copy it neatly.", null, "JS-ENG", true],
  ["Methali 20 na maana zake", "Haba na haba hujaza kibaba: kidogo kidogo hufanya kikubwa.\nAsiyefunzwa na mamaye hufunzwa na ulimwengu.\nMchumia juani hulia kivulini: anayefanya bidii hufaidika baadaye.\nPole pole ndio mwendo: kazi isiyo na haraka hufika mbali.\nPamoja tunaweza: umoja ni nguvu.\n(Orodha kamili ya methali 20 iko kwa mwalimu wa Kiswahili.)", null, "JS-KIS", true],
  ["Science for primary: BBC Bitesize", "Short, clear explanations and games on plants, soil, light, forces and machines. Choose a topic from this term and try the quiz at the end.", "https://www.bbc.co.uk/bitesize", "UP-SCT", true],
  ["Maths practice: fractions and place value", "Free practice questions with hints. Choose 'Arithmetic' or 'Fractions' and complete one set a week.", "https://www.khanacademy.org/math", "UP-MATH", true],
  ["African Storybook: free reading", "Hundreds of free stories in English and Kiswahili for children to read on a phone, tablet or computer. Read one story every week and write one new word in your reading log.", "https://africanstorybook.org/", "UP-ENG", true],
  ["Reading at home: Grade 3 story links", "Free picture stories in English and Kiswahili, written for children who are learning to read. Read one story aloud to a family member each week.", "https://storyweaver.org.in/", "LP-ENG", true],
  ["Counting and money games at home", "Ten-minute games for the week.\n1. Count the coins in a purse together and say the total.\n2. 'Shop' with real items: price five things between KSh 5 and KSh 50 and give change.\n3. Count in twos, fives and tens while walking.\n4. Name the time on the clock at meals.", null, "LP-MATH", true],
  ["Letter sounds to practise at home", "Sounds we are learning: s, a, t, p, i, n, m, d. Say each sound (not the letter name) and think of two words that start with it. Trace the sound in sand, flour or on a steamy window. Five minutes a day is plenty.", null, "PP-LANG", true],
  ["Library: how to borrow books", "Every learner may borrow two books at a time for two weeks. Books are returned to the library on Wednesday or Friday. A lost book is paid for at the price on its inside cover. Ask the librarian, Esther Achieng, for help finding a book you will enjoy.", null, null, true],
  ["Holiday study timetable (template)", "A simple weekly plan for the holidays: 1 hour of reading each morning, 30 minutes of Mathematics practice, 30 minutes of Kiswahili or English writing, and time for chores, play and rest. Fill in the times that suit your family and keep it on the wall.", null, null, true],
  ["Fieldwork guide: soil erosion (draft)", "Draft guide for next term's fieldwork: aims, equipment list, groups and a safety briefing. Not yet shared with learners.", null, "SS-GEO", false],
  ["Our county map pack (draft)", "Outline and relief maps of the county for Social Studies map work. To be checked before it is shared with the class.", null, "UP-SST", false],
];

const mod: DemoModule = {
  name: "classroom",
  about: "homework and learning materials",
  async run(ctx) {
    const classes = ctx.classes.filter((c) => ctx.learnersIn(c.id as string).length > 0);
    const subjectOf = new Map(ctx.subjects.map((s) => [s.id as string, s]));
    const subjectByCode = new Map(ctx.subjects.map((s) => [String(s.code), s]));

    // ------------------------------------------------------------------ homework
    await ctx.step("classroom: homework", async () => {
      const have = new Set((await ctx.list("/v1/tenants/{tenantId}/homework-items", "homework")).map((h) => `${h.class_id}|${h.subject_id}|${h.title}`));
      const days = ctx.schoolDays;
      if (days.length < 10) throw new Error("the term has too few school days so far to date homework in it");
      let made = 0, total = 0, skipped = 0;
      const perClass: string[] = [];
      for (const c of classes) {
        const slots = await ctx.list("/v1/tenants/{tenantId}/timetable-slots", "slots", { classId: c.id, active: true });
        const young = c.education_level === "pre_primary" || (c.education_level === "primary" && (c.form_level ?? 99) <= 3);
        let n = 0;
        for (const a of ctx.assignments.filter((x) => x.class_id === c.id)) {
          const subject = subjectOf.get(a.subject_id as string);
          const items = HOMEWORK[String(subject?.code)];
          if (!subject || !items) continue;
          const lessonDays = new Set(slots.filter((s) => s.subject_id === a.subject_id).map((s) => s.day_of_week as number));
          const todo: Array<{ body: Parameters<typeof ctx.client.post<"/v1/tenants/{tenantId}/homework-items">>[1] extends { body: infer B } ? B : never }> = [];
          items.forEach(([title, text, minutes, needs, handIn], i) => {
            total++;
            if (have.has(`${c.id}|${a.subject_id}|${title}`)) { skipped++; return; }
            // Early to late in the term; "Revision" items fall in the last two weeks. Due on a weekday the class has this subject.
            const f = /^revision/i.test(title) ? 0.9 + 0.07 * ctx.rnd("hw-rev", String(c.id), title) : 0.07 + 0.83 * (i + 0.2 + 0.6 * ctx.rnd("hw-pos", String(c.id), title)) / items.length;
            let idx = Math.min(days.length - 2, Math.max(3, Math.round(f * (days.length - 1))));
            if (lessonDays.size) for (const off of [0, 1, -1, 2, -2, 3, -3]) { const j = idx + off; if (j >= 3 && j <= days.length - 2 && lessonDays.has(dow(days[j]!))) { idx = j; break; } }
            const guide = young
              ? { about: ctx.pick(ABOUT, "hw-about", String(c.id), title), needs: needs ?? [], help: ctx.pick(HELP, "hw-help", String(c.id), title), avoid: ctx.pick(AVOID, "hw-avoid", String(c.id), title), minutes }
              : { needs: needs ?? [], minutes };
            todo.push({ body: { class_id: c.id as string, subject_id: a.subject_id as string, term_id: ctx.term.id as string, title, due_on: days[idx]!, body: text, hand_in: handIn ?? "paper", parent_guide: guide } });
          });
          const ok = await ctx.pool(todo, 4, async (x) => { await ctx.client.post("/v1/tenants/{tenantId}/homework-items", { ...ctx.t, body: x.body }); });
          made += ok; n += items.length;
        }
        perClass.push(`${String(c.name)} ${n}`);
      }
      return `${made} added (${skipped} already there of ${total} planned); per class: ${perClass.join(", ")}`;
    });

    // ------------------------------------------------------------------ learning materials
    await ctx.step("classroom: learning materials", async () => {
      const existing = new Map((await ctx.list("/v1/tenants/{tenantId}/learning-materials", "materials")).map((m) => [String(m.title), m]));
      let made = 0, published = 0, skipped = 0, kept = 0;
      for (const [title, description, url, code, publish] of MATERIALS) {
        const subject = code ? subjectByCode.get(code) : undefined;
        if (code && !subject) { skipped++; continue; }
        const a = subject ? ctx.assignments.find((x) => x.subject_id === subject.id) : undefined;
        let m = existing.get(title);
        if (!m) {
          const r = await ctx.client.post("/v1/tenants/{tenantId}/learning-materials", {
            ...ctx.t,
            body: { title, description, url, class_id: (a?.class_id as string | undefined) ?? null, subject_id: (subject?.id as string | undefined) ?? null },
          });
          m = r.material as Row;
          made++;
        }
        if (!publish) { kept++; continue; }
        if (!m.published_at && !m.archived_at) {
          await ctx.client.post("/v1/tenants/{tenantId}/learning-materials/{materialId}/publish", { path: { tenantId: ctx.tenantId, materialId: m.id as string }, tenantId: ctx.tenantId });
          published++;
        }
      }
      return `${made} added, ${published} published, ${kept} left as drafts${skipped ? `, ${skipped} skipped (subject not found)` : ""}; none needs an uploaded file`;
    });
  },
};
export default mod;
