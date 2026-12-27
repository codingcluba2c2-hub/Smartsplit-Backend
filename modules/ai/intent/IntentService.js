const ConfidenceScorer = require('./ConfidenceScorer');
const IntentResult = require('../dto/IntentResult');
const fastPathService = require('../fastpath/FastPathService');
const greetingService = require('../greetings/GreetingService');
const faqService = require('../faq/FAQService');
const hybridRetriever = require('../retrieval/HybridRetriever');
const actionDetector = require('./ActionDetector');

class IntentService {
  async detect(text) {
    const lowerText = text.toLowerCase();

    // 1. Action Engine (Highest Priority: Hardcoded deterministic action workflows)
    const action = actionDetector.detect(text);
    if (action.confidence >= 1.0) return action;

    // 2. Fast Path (Checks static & DB fastpath/faq rules)
    const fastPath = await fastPathService.detect(text);
    if (fastPath.confidence >= 0.8) return fastPath;
    
    // 3. Greetings
    const greeting = await greetingService.detect(lowerText);
    if (greeting && greeting.confidence >= 0.8) return greeting;
    
    // 4. FAQ
    const faq = await faqService.detect(text);
    if (faq.confidence >= 0.8) return faq;
    
    // 5. Personal Data (Database Queries)
    // Local regex to detect if user is asking about balances, expenses, totals, owes, groups, settlements
    if (/(expense|expenses|total|spend|spent|spending|balance|owe|owes|owed|pay|paid|due|dues|group|groups|how much|my share|share|pending|settle|settlement|settlements|transaction|transactions|recent|summary|overview|dashboard|report|history|friend|friends|member|members|kharch|kitna|hisab|hisaab|baki|len|den)/.test(lowerText)) {
      return new IntentResult('Database', 100, 'User is asking about personal account data');
    }
    
    // 6. Default to RAG Knowledge Base
    return new IntentResult('Unknown', 0, 'Fallback to RAG Knowledge Base');
  }
}

module.exports = new IntentService();
