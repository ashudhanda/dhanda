// Quotes library — plain text only, no ANSI colours (VS Code terminal me paste karne me dikkat na ho).
// status: 'Verified' = primary source (speech transcript, published text) se confirm hai.
// status: 'Attributed' = mashhoor quote hai par primary source pakka nahi hai — isko verified mat samjho.
// Koi citation invent nahi ki gayi hai; jo pakka nahi hai wo Attributed hai.

export const QUOTES = [
  // ---- rulers ----
  { text: 'Veni, vidi, vici.', author: 'Julius Caesar', category: 'rulers', meaning: 'Aaya, dekha, jeet liya — kaam ko jaldi aur poora karke dikhao.', status: 'Attributed' },
  { text: 'We shall fight on the beaches, we shall fight on the landing grounds, we shall fight in the fields and in the streets, we shall fight in the hills; we shall never surrender.', author: 'Winston Churchill', category: 'rulers', meaning: 'Haar manne se inkaar karo, chahe haalaat kitne bhi kharaab hon.', status: 'Verified' },
  { text: 'Government of the people, by the people, for the people, shall not perish from the earth.', author: 'Abraham Lincoln', category: 'rulers', meaning: 'Logon ki sarkaar logon ke liye hoti hai, aur use khatam nahi hone dena hai.', status: 'Verified' },
  { text: 'Impossible is a word to be found only in the dictionary of fools.', author: 'Napoleon Bonaparte', category: 'rulers', meaning: 'Naamumkin shabd sirf un logon ke liye hai jo koshish nahi karte.', status: 'Attributed' },
  { text: 'I had rather live a short life of glory than a long one of obscurity.', author: 'Alexander the Great', category: 'rulers', meaning: 'Lambi bekaar zindagi se chhoti shandaar zindagi behtar hai.', status: 'Attributed' },
  { text: 'I am the punishment of God. If you had not committed great sins, God would not have sent a punishment like me upon you.', author: 'Genghis Khan', category: 'rulers', meaning: 'Taakat ka dar hi kabhi-kabhi logon ko seedha rakhta hai.', status: 'Attributed' },
  { text: 'A man is great by deeds, not by birth.', author: 'Chanakya', category: 'rulers', meaning: 'Aadmi janm se nahi, kaam se bada hota hai.', status: 'Attributed' },
  { text: 'Dwell on the beauty of life. Watch the stars, and see yourself running with them.', author: 'Marcus Aurelius', category: 'rulers', meaning: 'Zindagi ki khoobsurti par dhyaan do, chhoti baaton me mat uljho.', status: 'Attributed' },
  // ---- freedom fighters ----
  { text: 'I have a dream that one day this nation will rise up and live out the true meaning of its creed: We hold these truths to be self-evident, that all men are created equal.', author: 'Martin Luther King Jr.', category: 'freedom fighters', meaning: 'Barabari ka sapna dekhna hi azaadi ki ladai ki shuruaat hai.', status: 'Verified' },
  { text: 'At the stroke of the midnight hour, when the world sleeps, India will awake to life and freedom.', author: 'Jawaharlal Nehru', category: 'freedom fighters', meaning: 'Azaadi ek pal me nahi milti, uske liye lambi raat se guzarna padta hai.', status: 'Verified' },
  { text: 'Be the change that you wish to see in the world.', author: 'Mahatma Gandhi', category: 'freedom fighters', meaning: 'Duniya badalni hai to pehle khud badlo.', status: 'Attributed' },
  { text: 'Give me blood, and I shall give you freedom.', author: 'Subhas Chandra Bose', category: 'freedom fighters', meaning: 'Azaadi muft me nahi milti, uski keemat chukani padti hai.', status: 'Attributed' },
  { text: 'It is easy to kill individuals, but you cannot kill the ideas.', author: 'Bhagat Singh', category: 'freedom fighters', meaning: 'Insaan ko maar sakte ho, soch ko nahi.', status: 'Attributed' },
  { text: 'Main apni Jhansi nahi dungi.', author: 'Rani Lakshmibai', category: 'freedom fighters', meaning: 'Apna haq kisi keemat par mat chhodo.', status: 'Attributed' },
  { text: 'If there is no struggle, there is no progress.', author: 'Frederick Douglass', category: 'freedom fighters', meaning: 'Bina sangharsh ke koi tarakki nahi hoti.', status: 'Attributed' },
  { text: 'It always seems impossible until it is done.', author: 'Nelson Mandela', category: 'freedom fighters', meaning: 'Kaam poora hone tak hi na-mumkin lagta hai.', status: 'Attributed' },
  // ---- fighters ----
  { text: 'Float like a butterfly, sting like a bee.', author: 'Muhammad Ali', category: 'fighters', meaning: 'Halki chaal aur tez waar — dono ek saath chahiye.', status: 'Verified' },
  { text: 'Be water, my friend.', author: 'Bruce Lee', category: 'fighters', meaning: 'Haalaat jaise hon, waisa dhal jao, tootna mat.', status: 'Verified' },
  { text: 'The supreme art of war is to subdue the enemy without fighting.', author: 'Sun Tzu', category: 'fighters', meaning: 'Sabse badi jeet wo hai jo bina ladai ke mil jaye.', status: 'Attributed' },
  { text: 'You must understand that there is more than one path to the top of the mountain.', author: 'Miyamoto Musashi', category: 'fighters', meaning: 'Manzil ek hai, raaste kai hain — ek raasta band ho to doosra dhoondho.', status: 'Attributed' },
  { text: 'Everyone has a plan until they get punched in the mouth.', author: 'Mike Tyson', category: 'fighters', meaning: 'Plan tabhi kaam aata hai jab asli chot lagne ke baad bhi tik paaye.', status: 'Attributed' },
  { text: 'I am not afraid, I was born to do this.', author: 'Joan of Arc', category: 'fighters', meaning: 'Apne kaam par bharosa ho to dar apne aap kam ho jata hai.', status: 'Attributed' },
  { text: 'Come back with your shield, or on it.', author: 'Spartan mothers (as reported by Plutarch)', category: 'fighters', meaning: 'Ya jeet ke wapas aao, ya koshish me haar ke — bina lade wapas mat aao.', status: 'Attributed' },
  { text: 'Karate is like boiling water: without heat, it returns to its tepid state.', author: 'Gichin Funakoshi', category: 'fighters', meaning: 'Practice rukte hi skill thandi pad jati hai, use garam rakhna padta hai.', status: 'Attributed' },
];

const ALIASES = {
  rulers: 'rulers', ruler: 'rulers',
  'freedom fighters': 'freedom fighters', 'freedom-fighter': 'freedom fighters',
  'freedom-fighter': 'freedom fighters', 'freedomfighters': 'freedom fighters', freedom: 'freedom fighters',
  fighters: 'fighters', fighter: 'fighters',
};

export function listCategories() {
  return [...new Set(QUOTES.map((q) => q.category))];
}

export function normalizeCategory(input) {
  if (!input) return null;
  return ALIASES[input.trim().toLowerCase()] || null;
}

export function quotesIn(category) {
  const norm = normalizeCategory(category);
  if (!norm) return [];
  return QUOTES.filter((q) => q.category === norm);
}

export function randomQuote(category) {
  const pool = category ? quotesIn(category) : QUOTES;
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

export function formatQuote(q) {
  return `"${q.text}"\n— ${q.author}\nCategory: ${q.category}\nMeaning: ${q.meaning}\nStatus: ${q.status}`;
}
