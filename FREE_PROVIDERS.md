# Dhanda — free providers signup checklist

Har provider ki key apne account se banao, phir SnapDeploy ke Container
Settings me Environment Variables me daalo. Key kabhi chat me ya repo me
mat bhejo. Jo key nahi hai, wo provider apne aap skip ho jata hai.

Free model lists rotate hoti rehti hain — koi default model 404 de to
us provider ke `<NAME>_MODELS` env me us waqt ka sahi model naam daal do,
code change nahi chahiye.

| # | Provider | Signup site | Env var | Free limit (Oct 2026 check) |
|---|----------|-------------|---------|------------------------------|
| 1 | Groq | console.groq.com | GROQ_KEYS | Bina card; 30 req/min, chhote models 14,400 req/day |
| 2 | Gemini | aistudio.google.com | GEMINI_KEYS | Bina card/billing; Flash models, limit project dashboard me |
| 3 | OpenRouter | openrouter.ai | OPENROUTER_KEYS | `:free` models $0; bina credits 50 req/day |
| 4 | Mistral | console.mistral.ai | MISTRAL_KEYS | Free Experiment tier; phone verify, card nahi |
| 5 | SambaNova | cloud.sambanova.ai | SAMBANOVA_KEYS | Jab koi payment method linked na ho; 20 req/day/model |
| 6 | Cohere | dashboard.cohere.com | COHERE_KEYS | Trial key: 1000 calls/month, non-commercial only |
| 7 | NVIDIA NIM | build.nvidia.com | NVIDIA_KEYS | Developer Program; prototyping only |
| 8 | Cerebras | cloud.cerebras.ai | CEREBRAS_KEYS | Status disputed — bharosa mat karo, ho to try hoga |
| 9 | Cloudflare Workers AI | cloudflare.com (Workers AI) | CLOUDFLARE_KEYS + CLOUDFLARE_ACCOUNT_ID | 10,000 Neurons/day |
| 10 | Z.ai (Zhipu) | open.bigmodel.cn | ZAI_KEYS | GLM Flash models free |
| 11 | DeepSeek | platform.deepseek.com | DEEPSEEK_KEYS | Standing free NAHI — sirf signup trial tokens, 30 din |
| 12 | Meta | (Meta Model API) | META_KEYS | Tumhare pehle wale order ke hisaab se pehla provider |
| — | Koi bhi aur site | Us site ka docs page | CUSTOM_BASE_URL + CUSTOM_KEYS + CUSTOM_MODELS | Jo bhi site OpenAI-compatible chat API deti ho |

Pehle Groq + Gemini se shuru karo — wo personal use ke liye sabse kaafi
hain. Baaki sirf backup hain, jab ek ka limit khatam ho to auto mode
agle provider par chala jayega.
