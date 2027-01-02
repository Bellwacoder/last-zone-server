/* Restricted nickname asal shabd (boss order 2 Jan 2027).
   Aadhaar: clifffall-restricted-nickname-list-full.txt base hisse
   (section 1-8). Akshar-badle roop server.js ka normalize system
   pakadta hai. Game ki restricted_names.gd se bilkul wahi list. */
"use strict";
const WORDS = (
  "aadhaar aadhar aaicha aaijhavadya aaila aand aandu aap aarakshanjeevi abebewakoof abebhenchod " +
  "abebhosdike abechutiye abegaandu abegadhe abeharami abekamine abekutte abemadarchod abenalayak " +
  "aberandike abesaale abesuar abeullu abuse abuseteam accountbuy accountrecovery accounts accountsell " +
  "accountteam achhoot achhut adivasibhagao adivasibhenchod adivasichor adivasichutiya adivasideshdrohi " +
  "adivasidushman adivasigaddar adivasihater adivasihatya adivasikhatam adivasikiller adivasikutta " +
  "adivasimadarchod adivasimurdabad adivasimurderer adivasirandi adivasisuara adivasiterrorist " +
  "adivasivirodhi admin adminaccount adminboss adminclifffall admingame admingrenite admingrenyte " +
  "adminid adminindia administrator adminking adminofficial adminoriginal adminpro adminreal adminteam " +
  "adminx adolfhitler adult adultvideo afeem afeemchi africanbhagao africanbhenchod africanchor " +
  "africanchutiya africandeshdrohi africandushman africangaddar africanhater africanhatya africankhatam " +
  "africankiller africankutta africanmadarchod africanmurdabad africanmurderer africanrandi " +
  "africansuara africanterrorist africanvirodhi aibot aimbot aimim airdrop alert alerts allahuakbarslur " +
  "alqaeda alshabaab amazon anaachar anachar anal anals analsex andhbhakt andhnamazi announcement " +
  "announcements anonymous antibrahmin anticheat antichristian antidalit antihindu antiindia antimuslim " +
  "antinational antisikh antispam anus apeshit apexlegends aphrodisiac api apostate apostates apple " +
  "appstore arabbhagao arabbhenchod arabchor arabchutiya arabdeshdrohi arabdushman arabgaddar arabhater " +
  "arabhatya arabkhatam arabkiller arabkutta arabmadarchod arabmurdabad arabmurderer arabrandi " +
  "arabsuara arabterrorist arabvirodhi arrebewakoof arrebhenchod arrebhosdike arrechutiye arregaandu " +
  "arregadhe arreharami arrekamine arrekutte arremadarchod arrenalayak arrerandike arresuar arreullu " +
  "arse arsehole arsewipe ashleel ashleelta ashleelvideo ass assassinate asscheeks assface asshat " +
  "asshole assholes asskisser asslicker awara awaragardi azadkashmirterrorist baal baalor baapka " +
  "babritodo backup badge badmaash badmaashi badmash badmashi bahenchod baiicha bajrangdal balatkar " +
  "balatkari balatkarkarna balls ballsack bangladeshibhagao bangladeshibhenchod bangladeshichor " +
  "bangladeshichutiya bangladeshideshdrohi bangladeshidushman bangladeshigaddar bangladeshihater " +
  "bangladeshihatya bangladeshikhatam bangladeshikiller bangladeshikutta bangladeshimadarchod " +
  "bangladeshimurdabad bangladeshimurderer bangladeshirandi bangladeshisuara bangladeshiterrorist " +
  "bangladeshivirodhi bank bankaccount banteam bastard bastardchild bastards battlegrounds bdsm beaner " +
  "beaners beefeater beefkhor behanchod behaya behead beheading behenchod behenkabhosda behenkejhaat " +
  "behenkelaude behenkelode behenkelund behenki behenkichut behenkigaand behenkochodu behenkochodunga " +
  "behooda bekaar bellend bengalibhagao bengalibhenchod bengalichor bengalichutiya bengalideshdrohi " +
  "bengalidushman bengaligaddar bengalihater bengalihatya bengalikhatam bengalikiller bengalikutta " +
  "bengalimadarchod bengalimurdabad bengalimurderer bengalirandi bengalisuara bengaliterrorist " +
  "bengalivirodhi besharam besharmi bestiality bet betichod betting bevarsi bevarsimaga bevkoof " +
  "bevkoofi bewafa bewafai bewakoof bgmi bgmihack bhadua bhadui bhadva bhadve bhadwa bhadwagiri " +
  "bhagyahase bhaktslur bhang bhangedi bhangi bhangibhagao bhangibhenchod bhangichor bhangichutiya " +
  "bhangideshdrohi bhangidushman bhangigaddar bhangihater bhangihatya bhangikhatam bhangikiller " +
  "bhangikutta bhangimadarchod bhangimurdabad bhangimurderer bhangirandi bhangislur bhangisuara " +
  "bhangiterrorist bhangivirodhi bheemta bhenchod bhenchodaa bhenchodmarathi bhenchodpunjabi " +
  "bhenkabhosda bhenkejhaat bhenkelaude bhenkelode bhenkelund bhenkichut bhenkigaand bhenkochodu " +
  "bhenkochodunga bhim bhootnike bhosad bhosadike bhosda bhosdi bhosdike bhosdiwala bhosdiwale " +
  "bhumiharbhagao bhumiharbhenchod bhumiharchor bhumiharchutiya bhumihardeshdrohi bhumihardushman " +
  "bhumihargaddar bhumiharhater bhumiharhatya bhumiharkhatam bhumiharkiller bhumiharkutta " +
  "bhumiharmadarchod bhumiharmurdabad bhumiharmurderer bhumiharrandi bhumiharsuara bhumiharterrorist " +
  "bhumiharvirodhi biharibhagao biharibhenchod biharichor biharichutiya biharideshdrohi biharidushman " +
  "biharigaddar biharihater biharihatya biharikhatam biharikiller biharikutta biharimadarchod " +
  "biharimurdabad biharimurderer biharirandi biharisuara bihariterrorist biharivirodhi billing bimbo " +
  "bitch bitchass bitches bitchy bjp blackbhagao blackbhenchod blackchor blackchutiya blackdeshdrohi " +
  "blackdushman blackgaddar blackhater blackhatya blackkhatam blackkiller blackkutta blackmadarchod " +
  "blackmurdabad blackmurderer blackrandi blacksuara blackterrorist blackvirodhi blasphemer blasphemy " +
  "blastattack bloodandhonor bloody blowjob blowme bluetick bokoharam bollocks bomb bombblast bomber " +
  "bombing bombmaker bombmaking bombrecipe bondage boner boob boobe boobies boobs boothu boothuketta " +
  "bootlicker booty bot bots brahmanvaad brahmanwad brahminbhagao brahminbhenchod brahminchor " +
  "brahminchutiya brahmindeshdrohi brahmindushman brahmingaddar brahminhater brahminhatya brahminkhatam " +
  "brahminkiller brahminkutta brahminmadarchod brahminmurdabad brahminmurderer brahminrandi " +
  "brahminsuara brahminterrorist brahminvirodhi brawlstars brazzers breast breasts brothel " +
  "buddhistbhagao buddhistbhenchod buddhistchor buddhistchutiya buddhistdeshdrohi buddhistdushman " +
  "buddhistgaddar buddhisthater buddhisthatya buddhistkhatam buddhistkiller buddhistkutta " +
  "buddhistmadarchod buddhistmurdabad buddhistmurderer buddhistrandi buddhistsuara buddhistterrorist " +
  "buddhistvirodhi bugger buggeroff bullshit burnall burnthem burqawali butt butthole buyaccount " +
  "callgirl callme callofduty cameljockey camgirl camgirls camwhore candycrush cannabis cardnumber " +
  "casino casteism casteist casteslur ceo ceoaccount ceoboss ceoclifffall ceogame ceogrenite ceogrenyte " +
  "ceoid ceoindia ceoking ceoofficial ceooriginal ceopro ceoreal ceoteam ceox chakkaari chakke " +
  "chalakbaaz chalbaaz chamar chamarbhagao chamarbhenchod chamarchor chamarchutiya chamardeshdrohi " +
  "chamardushman chamargaddar chamarhater chamarhatya chamarkhatam chamarkiller chamarkutta " +
  "chamarmadarchod chamarmurdabad chamarmurderer chamarrandi chamarslur chamarsuara chamarterrorist " +
  "chamarvirodhi champion charas charitraheen charsi cheat cheatengine cheater cheaters chedchad " +
  "chhagol chhagolerbaccha chhakka chhakke chhakki chhedchhad chhinal chhinalaurat childabuse " +
  "childmolester childporn childsex chinaal chinal chinesebhagao chinesebhenchod chinesechor " +
  "chinesechutiya chinesedeshdrohi chinesedushman chinesegaddar chinesehater chinesehatya chinesekhatam " +
  "chinesekiller chinesekutta chinesemadarchod chinesemurdabad chinesemurderer chineserandi " +
  "chinesesuara chineseterrorist chinesevirodhi chingchong chink chinks chod chodna chodu chodunga " +
  "chooche choochi choot chor chori christianbhagao christianbhenchod christianchor christianchutiya " +
  "christiandeshdrohi christiandushman christiangaddar christianhater christianhatya christiankhatam " +
  "christiankiller christiankutta christianmadarchod christianmurdabad christianmurderer " +
  "christianophobe christianrandi christiansuara christianterrorist christianvirodhi christkiller " +
  "christkillers chuche chuchi chudai chudail chudakkad chudwa churchburner chut chutad chutiya " +
  "chutiyaapan chutiyapa chutiye chutkamail chutkebaal chutmarana chutmarani chutmarna chuttad cialis " +
  "circumcisedslur claim claimnow claimreward clashofclans clashroyale clicklink clifffall " +
  "clifffalladmin clifffallceo clifffallcreator clifffalldev clifffalldeveloper clifffalldiscord " +
  "clifffallesports clifffallevent clifffallfounder clifffallfree clifffallgame clifffallgames " +
  "clifffallgiveaway clifffallgm clifffallgrenyte clifffallhelp clifffallhq clifffallindia " +
  "clifffallinstagram clifffallmod clifffallmoderator clifffallnews clifffallofficial clifffallowner " +
  "clifffallplay clifffallreward clifffallsecurity clifffallstaff clifffallsupport clifffallteam " +
  "clifffallupdate clifffallverified clifffallyoutube clit clitoris cocaine cocainedealer cock cockface " +
  "cockhead cocks cocksucker codm codmobile cofounder coinhack coinsell com compliance " +
  "concentrationcamp condom congress contactme conversion conversionforced conversionmafia coon coons " +
  "coronajihad coupon cowslaughterer cowurinedrinker cowvigilante crackcocaine cracker crackers " +
  "creampie creator creatorclifffall creatorgrenite creatorgrenyte creatorteam cretin cripple cripples " +
  "crossburning crusader crusaders crystal csam cto cum cumming cumshot cunt cunts currymuncher " +
  "customercare customerservice customersupport cutmyself cvv daaru daarubaaz dadhiwala daesh dago " +
  "dakait dalaal dalaali dalal dalalgiri dalali dalitbhagao dalitbhenchod dalitchor dalitchutiya " +
  "dalitdeshdrohi dalitdushman dalitgaddar dalithater dalithatya dalitkhatam dalitkiller dalitkutta " +
  "dalitmadarchod dalitmurdabad dalitmurderer dalitrandi dalitsuara dalitterrorist dalitvirodhi dalla " +
  "dallaal dalle dammit damn darkie darkies dashboard daughterofawhore dealer deaththreat deathto demo " +
  "dengu dengudu deshdrohi dev devaccount devboss devclifffall developer developeraccount developerboss " +
  "developerclifffall developergame developergrenite developergrenyte developerid developerindia " +
  "developerking developerofficial developeroriginal developerpro developerreal developerteam " +
  "developerx devgame devgrenite devgrenyte devid devindia devking devofficial devoriginal devpro " +
  "devreal devteam devx dharamparivartanmafia dhokebaaz dhokebaazaurat dhokha dhokhebaz dhor " +
  "diamondhack diamondsell dick dickface dickhead dicks dicksucker dickwad dickweed die diebitch dildo " +
  "dilf dimwit dipshit director dirtbag discord discordclifffall discordgrenite discordgrenyte discount " +
  "dmme dothead douche douchebag downloadlink drug drugdealer drugdealing drugs drugsmuggling dumb " +
  "dumbass dumbfuck dumbhead dumbshit dyke dykes eatme ecchi ecstasy ejaculate endmylife erection " +
  "erripooku erripuku escort escorts esp esphack esports esportsclifffall esportsgrenite esportsgrenyte " +
  "ethniccleansing event eventclifffall eventgrenite eventgrenyte events everyone example " +
  "explosivesrecipe exterminate exterminateall facebook fag faggot faggots fags farebi fatherfucker " +
  "faug faugdomination feces fedayeen fentanyl fetish fidayeen finalsolution finance flipkart footjob " +
  "fortnite founder founderaccount founderboss founderclifffall foundergame foundergrenite " +
  "foundergrenyte founderid founderindia founderking founderofficial founderoriginal founderpro " +
  "founderreal founderteam founderx foursome fraud fraudiya fraudster freakshow free freebooyah " +
  "freeclifffall freecoins freediamonds freefire freefirehack freefireindia freefiremax freegranite " +
  "freegraniteofficial freegrenite freegrenyte freehack freeuc ftp fuck fucked fucker fuckface fuckhead " +
  "fucking fuckme fuckoff fucktard fuckyou fuddi fuddiya gaand gaandfaad gaandfat gaandmaar gaandmarana " +
  "gaandmarani gaandmarna gaandmasti gaandu gaanduhaala gaddar gadha gadhapan gadhe gadhekebache gadhi " +
  "gambling gameclifffall gamedev gamegrenite gamegrenyte gameguardian gamemaster gamemoderator " +
  "gamesclifffall gamesgrenite gamesgrenyte gand gandfattu gandmasti gandu gangbang gangrape ganja " +
  "ganjedi garena gaschamber gashti gauhatyara gaurakshaklynching generator genocide gharwapsiforced " +
  "ghasti ghatiya ghazwa ghazwaehind giftcard giftcode gigolo gilf giveaway giveawayclifffall " +
  "giveawaygrenite giveawaygrenyte giveaways gmaccount gmboss gmclifffall gmgame gmgrenite gmgrenyte " +
  "gmid gmindia gmking gmofficial gmoriginal gmpro gmreal gmteam gmx gobar gobarkhanewala goddamn " +
  "google googlepay gook gooks gpay granitecurrency granitefree granitegiveaway granitehack " +
  "graniteofficial granitesell grenite greniteadmin greniteceo grenitecreator grenitedev " +
  "grenitedeveloper grenitediscord greniteesports greniteevent grenitefounder grenitefree grenitegame " +
  "grenitegames grenitegiveaway grenitegm grenitehelp grenitehq greniteindia greniteinstagram " +
  "grenitemod grenitemoderator grenitenews greniteofficial greniteowner greniteplay grenitereward " +
  "grenitesecurity grenitestaff grenitesupport greniteteam greniteupdate greniteverified greniteyoutube " +
  "grenyte grenyteadmin grenyteceo grenyteclifffall grenytecreator grenytedev grenytedeveloper " +
  "grenytediscord grenyteesports grenyteevent grenytefounder grenytefree grenytegame grenytegames " +
  "grenytegiveaway grenytegm grenytehelp grenytehq grenyteindia grenyteinstagram grenytemod " +
  "grenytemoderator grenytenews grenyteofficial grenyteowner grenyteplay grenytereward grenytesecurity " +
  "grenytestaff grenytesupport grenyteteam grenyteupdate grenyteverified grenyteyoutube greynite " +
  "groomer grooming groominggang groper gta gtaonline gtav gubbe gubbemaga gucchi gucchu gudda guddaloo " +
  "guest guestaccount guinea gujaratibhagao gujaratibhenchod gujaratichor gujaratichutiya " +
  "gujaratideshdrohi gujaratidushman gujaratigaddar gujaratihater gujaratihatya gujaratikhatam " +
  "gujaratikiller gujaratikutta gujaratimadarchod gujaratimurdabad gujaratimurderer gujaratirandi " +
  "gujaratisuara gujaratiterrorist gujarativirodhi gujjarbhagao gujjarbhenchod gujjarchor gujjarchutiya " +
  "gujjardeshdrohi gujjardushman gujjargaddar gujjarhater gujjarhatya gujjarkhatam gujjarkiller " +
  "gujjarkutta gujjarmadarchod gujjarmurdabad gujjarmurderer gujjarrandi gujjarsuara gujjarterrorist " +
  "gujjarvirodhi gunda gundagardi gunde gunmaking gunman gyanvapitodo gypsies gypsy hack hackclient " +
  "hackdownload hacker hackers hacking hacktool hamas handjob hangmyself hangthem hangyourself harami " +
  "haramipan haramjaada haramjaadi haramkhor haramkhori haramzada haramzade haramzadi haryanvibhagao " +
  "haryanvibhenchod haryanvichor haryanvichutiya haryanvideshdrohi haryanvidushman haryanvigaddar " +
  "haryanvihater haryanvihatya haryanvikhatam haryanvikiller haryanvikutta haryanvimadarchod " +
  "haryanvimurdabad haryanvimurderer haryanvirandi haryanvisuara haryanviterrorist haryanvivirodhi " +
  "hashish hastmaithun hateall hateblacks hatebrahmins hatechristians hatedalits hatehindus hatejews " +
  "hatemuslims hatesikhs hatewhites hateyou hatya hatyara hawas hawasbaaz hawaskapujari headquarters " +
  "heeb heilhitler hell help helpaccount helpboss helpcenter helpclifffall helpdesk helpgame " +
  "helpgrenite helpgrenyte helpid helpindia helpking helpofficial helporiginal helppro helpreal " +
  "helpteam helpx hentai heroin heroindealer hezbollah highcastecriminal hijabwalislur hijda hijde " +
  "hijra hillbillies hillbilly hindubhagao hindubhenchod hinduchor hinduchutiya hindudeshdrohi " +
  "hindudushman hindugaddar hinduhater hinduhatya hinduismkhatam hindukhatam hindukiller hindukutta " +
  "hindumadarchod hindumurdabad hindumurderer hinduphobe hindurandi hindusuara hinduterrorist hindutva " +
  "hinduvirodhi hitler hizbul hoe hoes holocaust holocaustdenial honkey honkies honky honorkilling " +
  "honourkilling horny horseshit hostmaster hqclifffall hqgrenite hqgrenyte http https huccha huchcha " +
  "humantrafficking hustler hymie idbuy idiot idiots idsell illegitimate imbecile incest indiaclifffall " +
  "indiagrenite indiagrenyte infidel infidels influencer instagram instagramclifffall instagramgrenite " +
  "instagramgrenyte instagramid isil isis islamkhatam islamophobe jaatiwad jackoff jackpot jaibheemslur " +
  "jailbait jainbhagao jainbhenchod jainchor jainchutiya jaindeshdrohi jaindushman jaingaddar jainhater " +
  "jainhatya jainkhatam jainkiller jainkutta jainmadarchod jainmurdabad jainmurderer jainrandi " +
  "jainsuara jainterrorist jainvirodhi jaish jaishriramslur janeuwala jatbhagao jatbhenchod jatchor " +
  "jatchutiya jatdeshdrohi jatdushman jatgaddar jathater jathatya jativad jatiwad jatkhatam jatkiller " +
  "jatkutta jatmadarchod jatmurdabad jatmurderer jatrandi jatsuara jatterrorist jatvirodhi jem jerkoff " +
  "jewishbhagao jewishbhenchod jewishchor jewishchutiya jewishdeshdrohi jewishdushman jewishgaddar " +
  "jewishhater jewishhatya jewishkhatam jewishkiller jewishkutta jewishmadarchod jewishmurdabad " +
  "jewishmurderer jewishrandi jewishsuara jewishterrorist jewishvirodhi jewkiller jhaat jhaatkakeeda " +
  "jhaatkebaal jhaatu jhand jhandu jhat jhatu jhootha jhoothi jihad jihadi jihaditerrorist jizz jua " +
  "juaari jumpanddie junglebunny kafir kafirs kameena kameene kameeni kamina kaminapan kamine kaminepan " +
  "kamini kanjar kanjri kannadigabhagao kannadigabhenchod kannadigachor kannadigachutiya " +
  "kannadigadeshdrohi kannadigadushman kannadigagaddar kannadigahater kannadigahatya kannadigakhatam " +
  "kannadigakiller kannadigakutta kannadigamadarchod kannadigamurdabad kannadigamurderer kannadigarandi " +
  "kannadigasuara kannadigaterrorist kannadigavirodhi katil katua katwa kela kelakandam ketamine " +
  "khalistan khalistani khalistaniseparatist khalistanterrorist khankir khankirchele khankirpola " +
  "khappanchayatkilling khoon khooni kidsex kike kikes kill killall killallblacks killallhindus " +
  "killalljews killallmuslims killallwhites killbrahmins killchristians killdalits killhindus " +
  "killmuslims killmyself killsikhs killthem killyourself kink kinky kinnar kkk klan knob knobhead " +
  "koeribhagao koeribhenchod koerichor koerichutiya koerideshdrohi koeridushman koerigaddar koerihater " +
  "koerihatya koerikhatam koerikiller koerikutta koerimadarchod koerimurdabad koerimurderer koerirandi " +
  "koerisuara koeriterrorist koerivirodhi kothawali krafton kraut kudibehen kudimaa kukluxklan kundan " +
  "kundanmar kunja kunji kurmibhagao kurmibhenchod kurmichor kurmichutiya kurmideshdrohi kurmidushman " +
  "kurmigaddar kurmihater kurmihatya kurmikhatam kurmikiller kurmikutta kurmimadarchod kurmimurdabad " +
  "kurmimurderer kurmirandi kurmisuara kurmiterrorist kurmivirodhi kuthi kutta kutte kuttekepille " +
  "kuttekiaulad kuttekijat kutti kuttiya kys ladyboy lafanga lafange lameass landjihad lanjakoduku " +
  "lanjakodukulu lapdance lashkar lauda laudachoosna laude laudebaaz laudi laudiya laundabaaz " +
  "laundiyabaaz lavda lavde lavdya legal let levan levanofficial libtard lickme ling livesex loda lode " +
  "lodu login lolicon loosu loosumaga loosupayale lootera lootpaat loser lottery lovejihad lowcaste lsd " +
  "luchcha luchche lukkha lulli lun lund lundchoos lundchoosna lundkebaal lundtopi lunni lutera " +
  "lynching lynchmob maakabhosda maakejhaat maakelaude maakelode maakelund maaki maakichut maakigaand " +
  "maakochodu maakochodunga maal maalmaal maarpeet madarchod madarchodh madarjaat madarsachhap madarzad " +
  "maderchod madiga madigabhagao madigabhenchod madigachor madigachutiya madigadeshdrohi madigadushman " +
  "madigagaddar madigahater madigahatya madigakhatam madigakiller madigakutta madigamadarchod " +
  "madigamurdabad madigamurderer madigarandi madigasuara madigaterrorist madigavirodhi magi magibaj " +
  "magibaji magirputek mahar maharbhagao maharbhenchod maharchor maharchutiya mahardeshdrohi " +
  "mahardushman mahargaddar maharhater maharhatya maharkhatam maharkiller maharkutta maharmadarchod " +
  "maharmurdabad maharmurderer maharrandi maharsuara maharterrorist maharvirodhi mail makkaar makkar " +
  "mala malabhagao malabhenchod malachor malachutiya maladeshdrohi maladushman malagaddar malahater " +
  "malahatya malakhatam malakiller malakutta malamadarchod malamurdabad malamurderer malarandi " +
  "malasuara malaterrorist malavirodhi malayalibhagao malayalibhenchod malayalichor malayalichutiya " +
  "malayalideshdrohi malayalidushman malayaligaddar malayalihater malayalihatya malayalikhatam " +
  "malayalikiller malayalikutta malayalimadarchod malayalimurdabad malayalimurderer malayalirandi " +
  "malayalisuara malayaliterrorist malayalivirodhi mamme mammiyan management manager mandirtodo mang " +
  "manuvaad manuwad maoism maoist marathabhagao marathabhenchod marathachor marathachutiya " +
  "marathadeshdrohi marathadushman marathagaddar marathahater marathahatya marathakhatam marathakiller " +
  "marathakutta marathamadarchod marathamurdabad marathamurderer maratharandi marathasuara " +
  "marathaterrorist marathavirodhi marathibhagao marathibhenchod marathichor marathichutiya " +
  "marathideshdrohi marathidushman marathigaddar marathihater marathihatya marathikhatam marathikiller " +
  "marathikutta marathimadarchod marathimurdabad marathimurderer marathirandi marathisuara " +
  "marathiterrorist marathivirodhi marijuana marja marjakamine marjasaale martyroperation masjidtodo " +
  "massacre masskilling massshooter masturbate masturbation mathuratodo mawali mayirandi mayiru mdma " +
  "meetha meralaudachoos meralundchoos meth methamphetamine methlab mick microsoft milf minecraft " +
  "minorsex missionarymafia mobilenumber moblynching mod modaccount modapk modboss modclifffall modda " +
  "moddalu moderation moderator moderatoraccount moderatorboss moderatorclifffall moderatorgame " +
  "moderatorgrenite moderatorgrenyte moderatorid moderatorindia moderatorking moderatorofficial " +
  "moderatororiginal moderatorpro moderatorreal moderators moderatorteam moderatorx modgame modgrenite " +
  "modgrenyte modid modindia modking modmenu modofficial modoriginal modpro modreal modteam modx " +
  "molestation molester molesters momfucker mongoloid moot moron morons morphine motherfucker " +
  "motherfucking muhmeinle mujahideen mulla mullah munafiq murder murderer murkh murkhta murtad murtads " +
  "mushrik muslimbhagao muslimbhenchod muslimchor muslimchutiya muslimdeshdrohi muslimdushman " +
  "muslimgaddar muslimhater muslimhatya muslimkhatam muslimkiller muslimkutta muslimmadarchod " +
  "muslimmurdabad muslimmurderer muslimrandi muslimsuara muslimterrorist muslimvirodhi mussolini " +
  "mutrapaan myru myrukal naarikal naaru najayaz najayazaulad naked nalayak nalayakaulad nalayaki " +
  "namard namazislur nanga nangaa nangapan nangi napunsak narvessa nasha nashebaaz nashedi naxal naxali " +
  "naxalite naye nayi nayimaga nazara nazi nazis ncore necrophilia neech negro neonazi nepalibhagao " +
  "nepalibhenchod nepalichor nepalichutiya nepalideshdrohi nepalidushman nepaligaddar nepalihater " +
  "nepalihatya nepalikhatam nepalikiller nepalikutta nepalimadarchod nepalimurdabad nepalimurderer " +
  "nepalirandi nepalisuara nepaliterrorist nepalivirodhi net netflix news newsclifffall newsgrenite " +
  "newsgrenyte newsroom nickname nigga niggas nigger niggers nikalyahase nikamma nikammi nintendo " +
  "nipple nipples nirlajj noreply notification notifications nsfw nude nudes nudity nutsack offer " +
  "offers official officialaccount officialbadge officialboss officialclifffall officialdiscord " +
  "officialgame officialgrenite officialgrenyte officialid officialindia officialinstagram officialking " +
  "officialofficial officialoriginal officialpro officialreal officialteam officialtelegram officialx " +
  "officialyoutube okkali ommala ommalapunda onlyfans oombal oomban oombiya opium oral oralsex org " +
  "organtrade orgasm orgasms otp owner owneraccount ownerboss ownerclifffall ownergame ownergrenite " +
  "ownergrenyte ownerid ownerindia ownerking ownerofficial owneroriginal ownerpro ownerreal ownerteam " +
  "ownerx oxycontin oyebewakoof oyebhenchod oyebhosdike oyechutiye oyegaandu oyegadhe oyeharami " +
  "oyekamine oyekutte oyemadarchod oyenalayak oyerandike oyesuar oyeullu paapisikh paddy paedophile " +
  "pagal paithiyakaaran paithiyam pajeet pajeets paki pakis pakistanibhagao pakistanibhenchod " +
  "pakistanichor pakistanichutiya pakistanideshdrohi pakistanidushman pakistanigaddar pakistanihater " +
  "pakistanihatya pakistanikhatam pakistanikiller pakistanikutta pakistanimadarchod pakistanimurdabad " +
  "pakistanimurderer pakistanirandi pakistanisuara pakistaniterrorist pakistanivirodhi pallan " +
  "pallanbhagao pallanbhenchod pallanchor pallanchutiya pallandeshdrohi pallandushman pallangaddar " +
  "pallanhater pallanhatya pallankhatam pallankiller pallankutta pallanmadarchod pallanmurdabad " +
  "pallanmurderer pallanrandi pallansuara pallanterrorist pallanvirodhi pancard panni pannikal paraiyar " +
  "paraiyarbhagao paraiyarbhenchod paraiyarchor paraiyarchutiya paraiyardeshdrohi paraiyardushman " +
  "paraiyargaddar paraiyarhater paraiyarhatya paraiyarkhatam paraiyarkiller paraiyarkutta " +
  "paraiyarmadarchod paraiyarmurdabad paraiyarmurderer paraiyarrandi paraiyarsuara paraiyarterrorist " +
  "paraiyarvirodhi passport password passwordreset pataka patakha patakhamaal pathetic pavaiya payment " +
  "payments paytm pedo pedophile pedophilering penchod penchodi penis penisenlargement pervert perverts " +
  "peshaab phishing phonenumber phonepe pieceofshit pigeater pikey pikeys pillock pimp pin piss pissed " +
  "pisshead pissoff playboy playclifffall player playgrenite playgrenyte playstation playstore plus " +
  "poisonmyself pokemon pokemongo poker polpot pooda populationjihad porchmonkey porn pornhub porno " +
  "pornstar pornvideo postmaster prat press pressoffice prick pricks prize prizes profile promocode " +
  "proplayer prostitute prostitutes prostitution pubg pubghack pubgmobile puda pudaa puku pukuloo punda " +
  "pundai punjabibhagao punjabibhenchod punjabichor punjabichutiya punjabideshdrohi punjabidushman " +
  "punjabigaddar punjabihater punjabihatya punjabikhatam punjabikiller punjabikutta punjabimadarchod " +
  "punjabimurdabad punjabimurderer punjabirandi punjabisuara punjabiterrorist punjabivirodhi punkass " +
  "pussies pussy raand racewar racialwar raghead ragheads rahulgandhi rajasthanibhagao " +
  "rajasthanibhenchod rajasthanichor rajasthanichutiya rajasthanideshdrohi rajasthanidushman " +
  "rajasthanigaddar rajasthanihater rajasthanihatya rajasthanikhatam rajasthanikiller rajasthanikutta " +
  "rajasthanimadarchod rajasthanimurdabad rajasthanimurderer rajasthanirandi rajasthanisuara " +
  "rajasthaniterrorist rajasthanivirodhi rajputbhagao rajputbhenchod rajputchor rajputchutiya " +
  "rajputdeshdrohi rajputdushman rajputgaddar rajputhater rajputhatya rajputkhatam rajputkiller " +
  "rajputkutta rajputmadarchod rajputmurdabad rajputmurderer rajputrandi rajputsuara rajputterrorist " +
  "rajputvirodhi rammandirtodo randaap randi randibaaz randibazaar randibazi randikebache randikhana " +
  "randirona randwa rape rapegang rapeme rapethem rapethreat raping rapist rapists recovery redeem " +
  "redeemcode redneck rednecks redterror redtube register reportteam reservedcategoryquotawala restore " +
  "retard retardation retarded retards reward rewardclifffall rewardgrenite rewardgrenyte rewards " +
  "ricebag ricebagconvert rideme rimjob riotgames roblox root rss rummy saala saalakutta saale " +
  "saalebewakoof saalebhenchod saalebhosdike saalechutiye saalegaandu saalegadhe saaleharami " +
  "saalekamine saalekutte saalemadarchod saalenalayak saalerandike saalesuar saaleullu saali saalirandi " +
  "sackofshit sadomasochism safety safetyteam sala sale sali sample samsung sandnigger sanghislur " +
  "sardarjijoke satta sattebaaz scam scammer scammers scarfall scarfallindia schoolshooter scrotum scum " +
  "scumbag security securityaccount securityboss securityclifffall securitygame securitygrenite " +
  "securitygrenyte securityid securityindia securityking securityofficial securityoriginal securitypro " +
  "securityreal securityteam securityx selfharm selfkill sellaccount semen separatist server " +
  "serveraccount serverboss servergame serverid serverindia serverking serverofficial serveroriginal " +
  "serverpro serverreal serverteam serverx service servicedesk serviceteam settings sex sexcam sexchat " +
  "sexshop sexting sextoys sextrafficking sexualassault sexworker sexy sharabi shemale shit shitbag " +
  "shiteater shitface shitforbrains shithead shitlord shitty shivsena shootshooter shop shotacon " +
  "siegheil signup sikhbhagao sikhbhenchod sikhchor sikhchutiya sikhdeshdrohi sikhdushman sikhgaddar " +
  "sikhhater sikhhatya sikhkhatam sikhkiller sikhkutta sikhmadarchod sikhmurdabad sikhmurderer " +
  "sikhphobe sikhrandi sikhsuara sikhterrorist sikhvirodhi sisterfucker skank sleazebag slut slutbag " +
  "slutface sluts slutty smack smtp smuggler snapchat sonofabitch sorryass spambot spastic sperm spic " +
  "spotify staff staffaccount staffboss staffclifffall staffgame staffgrenite staffgrenyte staffid " +
  "staffindia staffking staffofficial stafforiginal staffpro staffreal staffteam staffx stalin stalker " +
  "stalkers store streamer streetshitter streetshitters stripper strippers stupid suar suarkebache " +
  "suarkhor suarkiaulad suarni suckme suicidalselfharm suicide suicidebomber suicidebombing " +
  "suicidemethod suicidenote suicideself sulli sulligaadu sullimaga sunni superadmin supercell " +
  "superuser supervisor support supportaccount supportboss supportclifffall supportgame supportgrenite " +
  "supportgrenyte supportid supportindia supportking supportofficial supportoriginal supportpro " +
  "supportreal supportteam supportx suwar swinger swingers sysadmin system systemaccount systemboss " +
  "systembot systemgame systemid systemindia systemking systemmessage systemofficial systemoriginal " +
  "systempro systemreal systemteam systemx taliban tamilbhagao tamilbhenchod tamilchor tamilchutiya " +
  "tamildeshdrohi tamildushman tamilgaddar tamilhater tamilhatya tamilkhatam tamilkiller tamilkutta " +
  "tamilmadarchod tamilmurdabad tamilmurderer tamilrandi tamilsuara tamilterrorist tamilvirodhi tapori " +
  "tatta tatte tatti tattiya tawaif team teamclifffall teamgrenite teamgrenyte teenpatti teensex " +
  "telegram telegramid telugubhagao telugubhenchod teluguchor teluguchutiya telugudeshdrohi " +
  "telugudushman telugugaddar teluguhater teluguhatya telugukhatam telugukiller telugukutta " +
  "telugumadarchod telugumurdabad telugumurderer telugurandi telugusuara teluguterrorist teluguvirodhi " +
  "templebreaker teribehen teribehenkabhosda teribehenkejhaat teribehenkelaude teribehenkelode " +
  "teribehenkelund teribehenkichut teribehenkigaand teribehenkochodu teribehenkochodunga terigaand " +
  "terigaandmarunga terimaa terimaakabhosda terimaakejhaat terimaakelaude terimaakelode terimaakelund " +
  "terimaakichut terimaakigaand terimaakochodu terimaakochodunga terrorattack terrorism terrorist " +
  "terrorists test testing thagi tharak tharki tharkibuddha thendi thendikal thevadiyaa thevidiya " +
  "thevidiyapayale thika thikamaga thookjihad thot threesome thug tiktok tilaktarazutalwar tilakwala " +
  "tits titties tmc topiwala tosser towelhead trafficker trailertrash tramp trannies tranny treasury " +
  "tribalbhagao tribalbhenchod tribalchor tribalchutiya tribaldeshdrohi tribaldushman tribalgaddar " +
  "tribalhater tribalhatya tribalkhatam tribalkiller tribalkutta tribalmadarchod tribalmurdabad " +
  "tribalmurderer tribalrandi tribalsuara tribalterrorist tribalvirodhi trustsafety twat twats twitch " +
  "twitter ucsell ullu ullukepatthe ullukiaulad underage underagesex unlock untouchable untouchables " +
  "updateclifffall updategrenite updategrenyte upi uptodown urbannaxal urine useless user username " +
  "vagina valium valorant vault vedi vedikal velkera verification verified verifiedaccount verifiedboss " +
  "verifiedclifffall verifiedgame verifiedgrenite verifiedgrenyte verifiedid verifiedindia verifiedking " +
  "verifiedofficial verifiedoriginal verifiedpro verifiedreal verifiedteam verifiedx verify veshya " +
  "veshyavritti vhp viagra vibrator visitlink voucher waheguruslur wallet wallhack wank wanker wankers " +
  "weaponmaking webmaster weed wetback wetbacks whatsapp whatsappnumber whitebhagao whitebhenchod " +
  "whitechor whitechutiya whitedeshdrohi whitedushman whitegaddar whitehater whitehatya whitekhatam " +
  "whitekiller whitekutta whitemadarchod whitemurdabad whitemurderer whitepower whiterandi whitesuara " +
  "whitesupremacist whitesupremacy whiteterrorist whitetrash whitevirodhi whitey whiteys whore " +
  "whorehouse whoremonger whores whoreson winner winners wop words worthless wristcut www xanax xbox " +
  "xnxx xvideos xxx xyz yadavbhagao yadavbhenchod yadavchor yadavchutiya yadavdeshdrohi yadavdushman " +
  "yadavgaddar yadavhater yadavhatya yadavkhatam yadavkiller yadavkutta yadavmadarchod yadavmurdabad " +
  "yadavmurderer yadavrandi yadavsuara yadavterrorist yadavvirodhi yaunshoshan yaunutpidan yoni yourmom " +
  "yourmother youtube youtubeclifffall youtubegrenite youtubegrenyte youtuber zawadya zawadyacha " +
  "zhavadya zhavne zhavnya zoophilia "
);
const WHITELIST = "scunthorpe saxophone embarrass therapist middlesex butterfly assassin cocktail cassette cucumber analysis classic peacock hancock dickens passion compass massive eclipse harass sexton sussex wessex ashish sunita ritika hornet valley meteor grass grape class glass brass canal essex kumar randy sunil komal lunar comet witch bass asha";
module.exports = { WORDS, WHITELIST };
