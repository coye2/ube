#ifndef DISCORD_H
#define DISCORD_H
struct DiscordInfo { char details[100], state[100], image[200], join[200]; int players; };   /* players: 0 = no party shown */
void discord_show(const char *app, const DiscordInfo *info);               /* app: the application's ID, "" = off; info NULL = nothing shown. Cheap when nothing changed */
#endif
